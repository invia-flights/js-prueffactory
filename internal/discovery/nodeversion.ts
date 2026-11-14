import { dirname, join as joinPath } from "node:path";

import { readGuarded } from "../checks/readcap.ts";
import { base, ext } from "../gocompat/path.ts";
import { fields, sortStrings, trimSpace } from "../gocompat/strings.ts";
import * as json from "../gocompat/unmarshal.ts";
import { goString } from "../gocompat/utf8.ts";
import type { NodeRuntime } from "../resultset/types.ts";
import { isVersionRange } from "../resultset/version_range.ts";
import { shownImage, shownPath } from "../checks/shown_text.ts";
import {
  DefaultNodeMajor,
  nodeImage,
  nodeMajorOfCodename,
  nodeMajorOfName,
  SupportedNodeMajors,
  VariantAlpine,
  VariantDebian,
} from "../toolset/node.ts";
import { imageRef } from "../toolset/toolset.ts";
import { BuildOutput, TestData } from "./classify.ts";
import type { Package } from "./discovery.ts";
import { readManifest } from "./manifest.ts";
import { type NodeRange, parseNodeRange } from "./nodeengines.ts";
import type { Steps } from "./steps.ts";
import type { Unsupported } from "./testcommand.ts";

// Sources of a Node version, as the Report's `node.source` names them.
const nodeFromDefault = "default";
const nodeFromDockerfile = "dockerfile";
const nodeFromNvmrc = "nvmrc";
const nodeFromVersionFile = "node_version_file";
const nodeFromEngines = "engines";

// nodeUnsupportedCode is the reason code of a package whose Node version the
// tool cannot run.
const nodeUnsupportedCode = "node_version_unsupported";

// maxNodeFile bounds what discovery reads of a Dockerfile, .nvmrc or
// .node-version: these come from the project and are untrusted.
const maxNodeFile = 1 << 20;

// NodeChoice is the Node version a package runs on, where it came from and
// what else the project declares. It is the discovery result behind the
// Context's Node runtime, and it also says why a version is unsupported.
export interface NodeChoice {
  // version is the Node major as a decimal string. It is empty only when
  // `engines.node` is satisfied by no supported major.
  version: string;
  // source is one of "dockerfile", "nvmrc", "node_version_file", "engines"
  // and "default".
  source: string;
  // variant is VariantDebian or VariantAlpine.
  variant: string;
  // enginesLowest is the lowest Node version `engines.node` allows, as
  // "major.minor.patch", or empty when the package declares no range, the
  // range cannot be read or it has no lower bound. deps.engines judges the
  // package's code against it.
  enginesLowest: string;
  // notChecked lists every other declared version, as "<version> (<where>)",
  // sorted. Declarations that could not be understood are listed too.
  notChecked: string[];
  // unsupported is set when the version is outside the supported majors.
  // The package then has no Node runtime and nothing runs in it.
  unsupported: Unsupported | null;
}

export function newNodeChoice(fields: Partial<NodeChoice> = {}): NodeChoice {
  return {
    version: "",
    source: "",
    variant: "",
    enginesLowest: "",
    notChecked: [],
    unsupported: null,
    ...fields,
  };
}

// NodeDecl is one Node version a project declares; where is "Dockerfile",
// ".nvmrc", "engines.node", ...
interface NodeDecl {
  major: number;
  variant: string;
  where: string;
}

function declString(d: NodeDecl): string {
  return `${String(d.major)} (${d.where})`;
}

// nodeNotUnderstoodCode is the reason code of the Limitation of a package
// that has a source of its Node version the tool does not understand: a
// value it has no major for, or Dockerfiles that disagree.
const nodeNotUnderstoodCode = "node_version_not_understood";

// readNodeInfo decides the Node version and image variant of every package.
// It runs after readInstallInfo: a package whose Node version is unsupported
// gets the same reason for everything that needs installed dependencies,
// unless the package is already unsupported for another reason.
export function* readNodeInfo(
  root: string,
  pkgs: readonly Package[],
): Steps<void> {
  for (const pkg of pkgs) {
    pkg.nodeChoice = chooseNode(root, pkg);
    const u = pkg.nodeChoice.unsupported;
    if (u !== null && pkg.installUnsupported === null) {
      pkg.installUnsupported = u;
    }
    yield;
  }
}

// Problem is a source the tool tried and could not use: where it stands and
// what it holds, in words that are safe to show.
interface Problem {
  where: string;
  text: string;
}

// chooseNode follows the README's order of sources: the Dockerfile of the
// package's folder, .nvmrc, .node-version, engines.node and the default. A
// source that declares a version the tool does not understand is passed over
// and named in a Limitation of the package, with the source that decided.
function chooseNode(root: string, pkg: Package): NodeChoice {
  const notChecked: string[] = [];
  const note = (s: string) => notChecked.push(s);

  const dockerfiles = dockerfileDecls(root, pkg);
  const nvmrc = versionFileDecl(root, pkg.path, ".nvmrc");
  const nodeVersion = versionFileDecl(root, pkg.path, ".node-version");
  const [engines, enginesRaw] = readEngines(root, pkg.path);

  // Declarations that say something, but nothing the tool can use.
  if (nvmrc.kind === "text") {
    note(displayText(nvmrc.raw) + " (.nvmrc, not understood)");
  }
  if (nodeVersion.kind === "text") {
    note(displayText(nodeVersion.raw) + " (.node-version, not understood)");
  }
  if (engines === null && enginesRaw !== "") {
    note(displayText(enginesRaw) + " (engines.node, not understood)");
  }

  // problems are the sources before the one that decided that the tool
  // could not use.
  const problems: Problem[] = [];
  const finish = (c: NodeChoice, from: string): NodeChoice => {
    if (c.variant === "") c.variant = VariantDebian;
    c.enginesLowest = engines?.lowest() ?? "";
    sortStrings(notChecked);
    c.notChecked = dedupe(notChecked);
    for (const p of problems) {
      pkg.limitations.push({
        reason_code: nodeNotUnderstoodCode,
        message: `${p.where} ${p.text}; the Node version comes from ${from}.`,
      });
    }
    return c;
  };
  const chosenMajor = (
    major: number,
    source: string,
    variant: string,
    where: string,
  ): NodeChoice => {
    const c = newNodeChoice({ version: String(major), source, variant });
    if (!supportedMajor(major)) {
      c.unsupported = {
        code: nodeUnsupportedCode,
        reason: `Node ${String(major)}, declared in ${where}, is not supported: js-prueffactory runs Node ${supportedList()}`,
      };
    }
    return c;
  };
  // listOthers notes every declaration whose major differs from the chosen
  // one.
  const listOthers = (major: number) => {
    const others: NodeDecl[] = [];
    for (const d of dockerfiles) {
      if (d.major !== null) {
        others.push({ major: d.major, variant: d.variant, where: d.where });
      }
    }
    if (nvmrc.kind === "major") others.push(nvmrc.decl);
    if (nodeVersion.kind === "major") others.push(nodeVersion.decl);
    for (const d of others) if (d.major !== major) note(declString(d));
    if (engines !== null && !engines.satisfiedBy(major)) {
      note(displayText(enginesRaw) + " (engines.node)");
    }
  };

  const fromDockerfile = decideDockerfiles(dockerfiles);
  if (fromDockerfile.kind === "decided") {
    const d = fromDockerfile.decl;
    listOthers(d.major);
    return finish(
      chosenMajor(d.major, nodeFromDockerfile, d.variant, d.where),
      d.where,
    );
  }
  if (fromDockerfile.kind === "problem") problems.push(fromDockerfile.problem);

  for (const [file, source] of [
    [nvmrc, nodeFromNvmrc],
    [nodeVersion, nodeFromVersionFile],
  ] as const) {
    if (file.kind === "major") {
      listOthers(file.decl.major);
      return finish(
        chosenMajor(file.decl.major, source, "", file.decl.where),
        file.decl.where,
      );
    }
    if (file.kind === "text") {
      problems.push({
        where: shownPath(file.where),
        text: `declares ${displayText(file.raw)}, which js-prueffactory does not understand`,
      });
    }
  }
  if (engines !== null) {
    for (let i = SupportedNodeMajors.length - 1; i >= 0; i--) {
      const m = SupportedNodeMajors[i] ?? 0;
      if (engines.satisfiedBy(m)) {
        listOthers(m);
        return finish(
          newNodeChoice({ version: String(m), source: nodeFromEngines }),
          "engines.node",
        );
      }
    }
    return finish(
      newNodeChoice({
        source: nodeFromEngines,
        unsupported: {
          code: nodeUnsupportedCode,
          reason: `engines.node ${goQuote(displayText(enginesRaw))} is satisfied by none of the supported Node majors: js-prueffactory runs Node ${supportedList()}`,
        },
      }),
      "engines.node",
    );
  }
  if (enginesRaw !== "") {
    problems.push({
      where: "engines.node",
      text: `declares ${displayText(enginesRaw)}, which js-prueffactory does not understand`,
    });
  }
  return finish(
    newNodeChoice({
      version: String(DefaultNodeMajor),
      source: nodeFromDefault,
    }),
    `the default, Node ${String(DefaultNodeMajor)}`,
  );
}

// goQuote is %q of displayText's output, which holds only printable ASCII:
// a double-quoted string with no escapes needed.
function goQuote(s: string): string {
  return `"${s}"`;
}

function supportedMajor(m: number): boolean {
  return SupportedNodeMajors.includes(m);
}

// supportedList renders the supported majors as "22, 24 and 26".
function supportedList(): string {
  const parts = SupportedNodeMajors.map(String);
  if (parts.length < 2) return parts.join("");
  return parts.slice(0, -1).join(", ") + " and " + (parts.at(-1) ?? "");
}

// unusualText stands in the Report for text of the project that is neither a
// version range nor a known alias.
const unusualText = "(text with unusual characters)";

// nodeAlias is what .nvmrc and .node-version may name instead of a version:
// node, latest, lts/* and lts/<name>.
const nodeAlias = /^(?:node|latest|lts\/\*|lts\/[a-z][a-z0-9-]{0,30})$/;

// displayText makes text from the project fit for the Report: a version range
// of the grammar of npm or a known alias, cut to a bounded length. Anything
// else, a sentence included, is a placeholder.
function displayText(s: string): string {
  const text = trimSpace(s);
  if (!isVersionRange(text) && !nodeAlias.test(text)) {
    return unusualText;
  }
  let out = "";
  let n = 0;
  for (const r of text) {
    if (n === 40) {
      out += "...";
      break;
    }
    out += r;
    n++;
  }
  return out;
}

function dedupe(s: readonly string[]): string[] {
  return s.filter((v, i) => i === 0 || v !== s[i - 1]);
}

// readSmallFile reads a regular file of the project through the guarded
// reader: rel is the path below root, and a link that leaves root is a file
// that is not there (the Report names it in a `symlink_outside_root`
// Limitation). It never reads more than maxNodeFile bytes.
export function readSmallFile(root: string, rel: string): Uint8Array | null {
  const out = readGuarded(root, rel, { limit: maxNodeFile, over: "refuse" });
  return out.kind === "ok" ? out.data : null;
}

// ---- Dockerfiles

// isDockerfileName says whether a file name is that of a Dockerfile:
// Dockerfile, Dockerfile.<suffix> or <name>.Dockerfile, in any case of the
// extension form.
function isDockerfileName(name: string): boolean {
  if (name === "Dockerfile") return true;
  if (name.startsWith("Dockerfile.")) {
    // Dockerfile.md and the like are documents, not build files.
    const e = ext(name).toLowerCase();
    return ![
      ".md",
      ".txt",
      ".json",
      ".yml",
      ".yaml",
      ".sh",
      ".js",
      ".html",
    ].includes(e);
  }
  return name.endsWith(".Dockerfile") || name.endsWith(".dockerfile");
}

// DockerDecl is the Node image the last `FROM` line of a Dockerfile names.
interface DockerDecl {
  // where is the path of the Dockerfile in the project, as it may be shown.
  where: string;
  // name is the file's name in the package's folder.
  name: string;
  // major is the major the image's tag stands for, or null when the tag is
  // none the tool understands.
  major: number | null;
  variant: string;
  // image is the image as the line gives it once the defaults of the ARG
  // instructions are filled in.
  image: string;
}

// dockerfileDecls returns what the Dockerfiles directly in the package's
// folder declare: the last `FROM` line of each that names the Node image. A
// Dockerfile in a subfolder (`.devcontainer/Dockerfile`) never counts. Nested
// packages' files are not in pkg.files, and Test data and Build output do not
// count.
function dockerfileDecls(root: string, pkg: Package): DockerDecl[] {
  const out: DockerDecl[] = [];
  for (const f of pkg.files) {
    if (
      f.class === TestData ||
      f.class === BuildOutput ||
      f.packageRel.includes("/") ||
      !isDockerfileName(base(f.path))
    ) {
      continue;
    }
    const data = readSmallFile(root, f.path);
    if (data === null) continue;
    const from = lastNodeFrom(goString(data));
    if (from) {
      out.push({ where: shownPath(f.path), name: f.packageRel, ...from });
    }
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

// DockerfileAnswer is what the Dockerfiles of a folder say about the Node
// version: nothing, a decision, or a problem that leaves it to the next
// source.
type DockerfileAnswer =
  | { kind: "none" }
  | { kind: "decided"; decl: NodeDecl }
  | { kind: "problem"; problem: Problem };

// decideDockerfiles applies the README's rule: the file named `Dockerfile`
// decides; without one, the other Dockerfiles of the folder decide when they
// all name the same major.
function decideDockerfiles(decls: readonly DockerDecl[]): DockerfileAnswer {
  const plain = decls.find((d) => d.name === "Dockerfile");
  const group = plain ? [plain] : decls;
  const first = group[0];
  if (first === undefined) return { kind: "none" };
  const unknown = group.find((d) => d.major === null);
  if (unknown) {
    return {
      kind: "problem",
      problem: {
        where: unknown.where,
        text: `declares ${shownImage(unknown.image)}, which js-prueffactory does not understand`,
      },
    };
  }
  const majors = new Set(group.map((d) => d.major));
  if (majors.size === 1 && first.major !== null) {
    return {
      kind: "decided",
      decl: {
        major: first.major,
        variant: group.every((d) => d.variant === VariantAlpine)
          ? VariantAlpine
          : VariantDebian,
        where: group.map((d) => d.where).join(", "),
      },
    };
  }
  const names = group.map((d) => d.where).join(", ");
  const list = [...majors].map(String).join(", ");
  return {
    kind: "problem",
    problem: {
      where: `The Dockerfiles ${names}`,
      text: `name different Node versions (${list}), so none of them decides`,
    },
  };
}

// numericTag is the version part of a tag: a major and optional minor and
// patch.
const numericTag = /^[0-9]{1,4}(?:\.[0-9]{1,4}){0,2}$/;
// tagSuffix is what follows the version of a tag of the official image, such
// as -alpine3.20.
const tagSuffix = /^[A-Za-z0-9._-]{0,64}$/;

// maxArgValue bounds the value of an ARG and of an image after the ARG values
// are filled in: a value over it stands for nothing, so that ARG values made
// of each other cannot grow without a bound. A FROM line that needs such a
// value is a Node version the tool does not understand.
const maxArgValue = 512;

// expandArgs fills the defaults of ARG instructions into text: `$NAME`,
// `${NAME}`, `${NAME:-default}` and `${NAME-default}`. ok is false when a
// variable has no value, when a form is not one of these, or when the result
// is over maxArgValue; the variable then stays in the text as written.
function expandArgs(
  s: string,
  args: ReadonlyMap<string, string>,
): { text: string; ok: boolean } {
  let out = "";
  let ok = true;
  let i = 0;
  while (i < s.length) {
    if (out.length > maxArgValue) return { text: out, ok: false };
    const c = s[i] ?? "";
    if (c !== "$") {
      out += c;
      i++;
      continue;
    }
    const braced = s[i + 1] === "{";
    let j = i + (braced ? 2 : 1);
    const start = j;
    while (j < s.length && isNameChar(s[j] ?? "")) j++;
    const name = s.slice(start, j);
    if (name === "" || isDigit(name[0] ?? "")) {
      out += c;
      i++;
      continue;
    }
    let modifier = "";
    if (braced) {
      const close = s.indexOf("}", j);
      if (close < 0) {
        out += s.slice(i);
        return { text: out, ok: false };
      }
      modifier = s.slice(j, close);
      j = close + 1;
    }
    const value = args.get(name);
    if (modifier === "") {
      if (value === undefined) ok = false;
      out += value ?? s.slice(i, j);
    } else if (modifier.startsWith(":-") || modifier.startsWith("-")) {
      const dash = modifier.startsWith(":-") ? 2 : 1;
      const fallback = modifier.slice(dash);
      if (value === undefined || (dash === 2 && value === "")) {
        if (fallback.includes("$")) ok = false;
        out += fallback;
      } else {
        out += value;
      }
    } else {
      ok = false;
      out += s.slice(i, j);
    }
    i = j;
  }
  return { text: out, ok: ok && out.length <= maxArgValue };
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isNameChar(c: string): boolean {
  return (
    isDigit(c) || c === "_" || (c >= "A" && c <= "Z") || (c >= "a" && c <= "z")
  );
}

// unquote drops one pair of quotes around a value.
function unquote(v: string): string {
  const q = v[0];
  if (v.length >= 2 && (q === '"' || q === "'") && v.endsWith(q)) {
    return v.slice(1, -1);
  }
  return v;
}

// argName is the name of an ARG, as Docker allows it.
const argName = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface NodeFrom {
  major: number | null;
  variant: string;
  image: string;
}

// lastNodeFrom finds the last `FROM` line of a Dockerfile whose image is
// Node, whatever registry or path stands before it, and returns what its tag
// stands for. The defaults of the ARG instructions before the first FROM are
// filled in, as Docker does for a FROM line. The major is null when the tag
// is none the tool understands (a variable without a value, a name that is
// no tag of Node).
function lastNodeFrom(dockerfile: string): NodeFrom | null {
  let found: NodeFrom | null = null;
  const args = new Map<string, string>();
  const stages = new Set<string>();
  let seenFrom = false;
  for (const line of logicalLines(dockerfile)) {
    const f = fields(line);
    const instruction = f[0] ?? "";
    if (/^arg$/i.test(instruction) && !seenFrom) {
      for (const word of f.slice(1)) {
        const eq = word.indexOf("=");
        const name = eq < 0 ? word : word.slice(0, eq);
        if (!argName.test(name)) continue;
        const value =
          eq < 0 ? undefined : expandArgs(unquote(word.slice(eq + 1)), args);
        if (value?.ok) args.set(name, value.text);
        else args.delete(name);
      }
      continue;
    }
    // strings.EqualFold with "FROM": only ASCII letters fold to these.
    if (f.length < 2 || !/^from$/i.test(instruction)) continue;
    seenFrom = true;
    const words = f.slice(1);
    const asAt = words.findIndex((w) => /^as$/i.test(w));
    const stage = asAt > 0 ? (words[asAt + 1] ?? "").toLowerCase() : "";
    const imageWord = words.find((w) => !w.startsWith("--")) ?? "";
    const expanded = expandArgs(imageWord, args);
    const at = expanded.text.indexOf("@");
    const ref = at < 0 ? expanded.text : expanded.text.slice(0, at);
    const slash = ref.lastIndexOf("/");
    const colon = ref.indexOf(":", slash + 1);
    const name = colon < 0 ? ref : ref.slice(0, colon);
    const tag = colon < 0 ? null : ref.slice(colon + 1);
    // `FROM node` after a stage of that name is the stage, not the image.
    const isStage = slash < 0 && colon < 0 && at < 0 && stages.has(name);
    if (stage !== "") stages.add(stage);
    if (name.slice(slash + 1) !== "node" || isStage) continue;
    found = { ...tagMajor(tag, at >= 0, expanded.ok), image: expanded.text };
  }
  return found;
}

// tagMajor is the major and variant a tag of the Node image stands for. A tag
// is a version (22, 22.3.1, 22-alpine3.20) or a name of NodeNames (lts,
// current, latest, a codename), each with an optional suffix. No tag means
// `latest`, unless the image is named by its digest.
function tagMajor(
  tag: string | null,
  hasDigest: boolean,
  resolved: boolean,
): { major: number | null; variant: string } {
  if (tag === null) {
    return {
      major:
        hasDigest || !resolved ? null : (nodeMajorOfName("latest") ?? null),
      variant: VariantDebian,
    };
  }
  const dash = tag.indexOf("-");
  const head = dash < 0 ? tag : tag.slice(0, dash);
  const suffix = dash < 0 ? "" : tag.slice(dash + 1);
  const variant = suffix.includes("alpine") ? VariantAlpine : VariantDebian;
  if (!resolved || !tagSuffix.test(suffix)) return { major: null, variant };
  if (numericTag.test(head)) {
    return { major: Number(head.split(".")[0]), variant };
  }
  return { major: nodeMajorOfName(head) ?? null, variant };
}

// logicalLines joins backslash continuations and drops comments and blank
// lines, as a Dockerfile reads its instructions.
export function logicalLines(s: string): string[] {
  return numberedLogicalLines(s).map((l) => l.text);
}

// NumberedLine is a logical line of a file and the number of its first
// physical line, counted from 1.
export interface NumberedLine {
  text: string;
  line: number;
}

// numberedLogicalLines is logicalLines with the line each logical line starts
// on.
export function numberedLogicalLines(s: string): NumberedLine[] {
  const out: NumberedLine[] = [];
  let cur = "";
  let first = 0;
  let n = 0;
  for (const raw of s.replaceAll("\r\n", "\n").split("\n")) {
    n++;
    const line = trimSpace(raw);
    if (line.startsWith("#")) continue;
    if (cur === "") first = n;
    if (line.endsWith("\\")) {
      cur += line.slice(0, -1) + " ";
      continue;
    }
    cur += line;
    if (trimSpace(cur) !== "") out.push({ text: cur, line: first });
    cur = "";
  }
  if (trimSpace(cur) !== "") out.push({ text: cur, line: first });
  return out;
}

// ---- .nvmrc, .node-version and engines.node

// versionLine is what `.nvmrc` and `.node-version` may hold: a version with
// an optional leading v and optional x or * for the parts after the major.
const versionLine = /^v?([0-9]{1,4})(\.([0-9]{1,6}|x|\*)){0,2}$/;

// nvmName is the major a name in `.nvmrc` or `.node-version` stands for, or
// undefined: `lts/*`, `lts/<codename>`, `node`, `stable` and `latest`. The
// names are the table of the toolset.
function nvmName(line: string): number | undefined {
  const t = line.toLowerCase();
  if (t === "node" || t === "stable") return nodeMajorOfName("current");
  if (t === "latest") return nodeMajorOfName("latest");
  if (t === "lts/*") return nodeMajorOfName("lts");
  if (t.startsWith("lts/")) return nodeMajorOfCodename(t.slice(4));
  return undefined;
}

// VersionFile is what a version file says: nothing (no file, or no line), a
// version, or text that is not a version.
type VersionFile =
  | { kind: "none" }
  | { kind: "major"; decl: NodeDecl }
  | { kind: "text"; raw: string; where: string };

// versionFileDecl reads the first line of the nearest version file: the one
// in the package's folder or in the closest folder above it inside the
// project. A name of the toolset's table counts as the major it stands for.
// A line that is neither a version nor such a name is text the tool does not
// understand. `where` is the file's name in the package's folder and its
// path in the project above it.
function versionFileDecl(root: string, dir: string, name: string): VersionFile {
  for (let d = dir; ; d = dirname(d)) {
    const rel = joinPath(d, name);
    const data = readSmallFile(root, rel);
    if (data !== null) {
      return readVersionFile(goString(data), d === dir ? name : rel);
    }
    if (d === "." || d === "" || d === dirname(d)) return { kind: "none" };
  }
}

// readVersionFile reads the text of a version file. rel is the file's path as
// the project spells it, which is project text: `where` holds it only when it
// looks harmless, because it reaches the Report in a reason, a note of the
// other declared versions and a Limitation.
function readVersionFile(text: string, rel: string): VersionFile {
  const where = shownPath(rel);
  let t = text;
  if (t.startsWith("﻿")) t = t.slice(1);
  for (const raw of t.split("\n")) {
    const line = trimSpace(raw);
    if (line === "" || line.startsWith("#")) continue;
    const m = versionLine.exec(line);
    if (m) {
      return {
        kind: "major",
        decl: { major: Number(m[1]), variant: "", where },
      };
    }
    const named = nvmName(line);
    if (named !== undefined) {
      return { kind: "major", decl: { major: named, variant: "", where } };
    }
    return { kind: "text", raw: line, where };
  }
  return { kind: "none" };
}

const enginesSchema: json.Schema = {
  kind: "struct",
  type: 'struct { Engines struct { Node json.RawMessage "json:\\"node\\"" } "json:\\"engines\\"" }',
  fields: [
    {
      name: "engines",
      schema: {
        kind: "struct",
        type: 'struct { Node json.RawMessage "json:\\"node\\"" }',
        fields: [{ name: "node", schema: { kind: "raw" } }],
      },
    },
  ],
};

// readEngines reads `engines.node` of the package's package.json. It returns
// the parsed range, or null with the text when the range cannot be
// understood.
function readEngines(root: string, dir: string): [NodeRange | null, string] {
  const read = readManifest(root, joinPath(root, dir));
  if (read.kind !== "ok") return [null, ""];
  let node: Uint8Array | null;
  try {
    const m = json.unmarshal(read.data, enginesSchema) as {
      engines: { node: Uint8Array | null };
    };
    node = m.engines.node;
  } catch {
    return [null, ""];
  }
  if (node === null || node.length === 0) return [null, ""];
  let raw: string;
  try {
    raw = json.unmarshal(node, json.stringSchema) as string;
  } catch {
    return [null, ""];
  }
  const r = parseNodeRange(raw);
  return [r, raw];
}

// ---- Runtime

// nodeRuntimeFor builds the Node runtime of a package Context from the
// chosen version, or returns null when the version is unsupported.
export function nodeRuntimeFor(pkg: Package): NodeRuntime | null {
  const c = pkg.nodeChoice;
  if (c.unsupported !== null) return null;
  if (!/^[+-]?[0-9]+$/.test(c.version)) return null;
  const major = Number(c.version);
  const img = nodeImage(major, c.variant);
  if (!img) {
    throw new Error(`toolset has no Node ${String(major)} ${c.variant} image`);
  }
  return {
    version: c.version,
    source: c.source,
    image: imageRef(img),
    image_digest: img.digest,
    variant: c.variant,
    not_checked_versions: [...c.notChecked],
  };
}
