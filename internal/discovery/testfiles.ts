import { join as joinPath } from "node:path";

import { clean, ext, isAbs } from "../gocompat/path.ts";
import { globMatch } from "../glob/glob.ts";
import { stringsOf, trimSpace } from "../gocompat/strings.ts";
import * as json from "../gocompat/unmarshal.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { Source, TestCode } from "./classify.ts";
import type { File, Package, Project } from "./discovery.ts";
import { generatorScripts } from "./generators.ts";
import { cut } from "./nodetestargs.ts";
import { nodeTestPatternsTooComplex } from "./nodetestfiles.ts";
import type { Steps } from "./steps.ts";
import { findOtherRunners, otherRunnersUnsupported } from "./runner_search.ts";
import { resolveTestScript } from "./testchain.ts";
import {
  placeholderTest,
  RunnerMocha,
  RunnerNodeTest,
  newSuite,
  type Suite,
  type TestSetup,
} from "./testcommand.ts";
import { readManifest, unreadableManifest } from "./manifest.ts";
import { readRegular } from "./tsemit.ts";
import { appendAll } from "../gocompat/append.ts";

// mochaConfigNames are the Mocha config files in a package's folder, in the
// order Mocha looks for them.
const mochaConfigNames = [
  ".mocharc.cjs",
  ".mocharc.js",
  ".mocharc.yaml",
  ".mocharc.yml",
  ".mocharc.json",
  ".mocharc.jsonc",
  ".mocharc.mjs",
];

// readTestInfo reads how every package runs its own tests, and marks the
// files the runner loads as Test code. It reads `scripts.test` and the Mocha
// config file as text and never runs either.
export function* readTestInfo(root: string, proj: Project): Steps<void> {
  const loaded = new Set<string>();
  for (const pkg of proj.packages) {
    yield;
    const dir = joinPath(root, pkg.path);
    const keys = readManifestKeys(root, dir);
    pkg.mochaKey = keys.mocha !== null;
    pkg.tests = testCommandOf(root, dir, pkg, keys);
    pkg.mochaDependency = readMochaDependency(root, dir);
    pkg.generatorScripts = generatorScripts(readScripts(root, dir));
    if (pkg.tests?.unsupported !== null) continue;
    let tooComplex = false;
    for (const suite of pkg.tests.suites) {
      if (suite.runner === RunnerNodeTest) {
        tooComplex ||= nodeTestPatternsTooComplex(suite.args);
        continue;
      }
      if (suite.runner !== RunnerMocha) continue;
      const found = loadedByMocha(root, dir, pkg, suite);
      for (const f of found.files) loaded.add(f);
      tooComplex ||= found.tooComplex;
    }
    if (tooComplex) {
      pkg.limitations.push({
        reason_code: tooComplexCode,
        message: tooComplexMessage,
      });
    }
  }
  if (loaded.size === 0) return;
  const reclassify = (files: File[]) => {
    for (const f of files) {
      if (loaded.has(f.path) && f.class === Source) f.class = TestCode;
    }
  };
  reclassify(proj.files);
  yield;
  for (const pkg of proj.packages) {
    reclassify(pkg.files);
    yield;
  }
}

// testCommandOf decides how a package runs its tests: its `scripts.test`, or
// Mocha when a `.mocharc.*` file sits in the package folder or the manifest
// has a `mocha` key and the script is missing or only npm's placeholder.
// Without either it looks for a runner in the other places of the package
// (see findOtherRunners): tests the tool does not run make the package
// unsupported, and the Report says where they are. It returns null for a
// package without tests.
function testCommandOf(
  root: string,
  dir: string,
  pkg: Package,
  keys: ManifestKeys,
): TestSetup | null {
  if (pkg.manifestCause !== null) {
    // An unreadable manifest is not "no test script": the package says why.
    return {
      suites: [],
      script: "",
      unsupported: unreadableManifest(pkg.path, pkg.manifestCause).unsupported,
      leftOut: [],
    };
  }
  const scripts = readScripts(root, dir);
  const script = trimSpace(scripts.get("test") ?? "");
  if (script !== "" && !placeholderTest.test(script)) {
    scripts.set("test", script);
    return resolveTestScript(scripts);
  }
  const name = mochaConfigName(pkg);
  if (name !== "" || keys.mocha !== null) {
    return {
      suites: [
        newSuite({
          runner: RunnerMocha,
          origin: name !== "" ? name : "package.json",
        }),
      ],
      script: "",
      unsupported: null,
      leftOut: [],
    };
  }
  const rootFiles: string[] = [];
  for (const f of pkg.files) {
    if (!f.packageRel.includes("/")) rootFiles.push(f.packageRel);
  }
  const found = findOtherRunners(scripts, rootFiles, keys.jest);
  if (found.length === 0) return null;
  return {
    suites: [],
    script: "",
    unsupported: otherRunnersUnsupported(found),
    leftOut: [],
  };
}

// manifestBytes is the package's package.json as readManifest reads it, or
// null when it cannot be read (the package's Limitation says why).
function manifestBytes(root: string, dir: string): Uint8Array | null {
  const read = readManifest(root, dir);
  return read.kind === "ok" ? read.data : null;
}

const scriptsSchema: json.Schema = {
  kind: "struct",
  type: 'struct { Scripts map[string]interface {} "json:\\"scripts\\"" }',
  fields: [
    {
      name: "scripts",
      schema: {
        kind: "map",
        type: "map[string]interface {}",
        elem: { kind: "any" },
      },
    },
  ],
};

// readScripts reads the string-valued `scripts` of the package's manifest. A
// manifest that is missing or not JSON has none.
export function readScripts(root: string, dir: string): Map<string, string> {
  const scripts = new Map<string, string>();
  const data = manifestBytes(root, dir);
  if (data === null) return scripts;
  let m: { scripts: Map<string, json.AnyValue> | null };
  try {
    m = json.unmarshal(data, scriptsSchema) as typeof m;
  } catch {
    return scripts;
  }
  for (const [k, v] of m.scripts ?? []) {
    if (typeof v === "string") scripts.set(k, v);
  }
  return scripts;
}

const keysSchema: json.Schema = {
  kind: "struct",
  type: 'struct { Jest interface {} "json:\\"jest\\""; Mocha interface {} "json:\\"mocha\\"" }',
  fields: [
    { name: "jest", schema: { kind: "any" } },
    { name: "mocha", schema: { kind: "any" } },
  ],
};

// ManifestKeys are the keys of the manifest that configure a test runner.
interface ManifestKeys {
  // jest is true when the manifest has a `jest` key that holds a value.
  jest: boolean;
  // mocha is the object of the `mocha` key, null when there is none or it is
  // no object.
  mocha: Map<string, json.AnyValue> | null;
}

// readManifestKeys reads the `jest` and `mocha` keys of the package's
// manifest. A manifest that is missing or not JSON has neither.
function readManifestKeys(root: string, dir: string): ManifestKeys {
  const none = { jest: false, mocha: null };
  const data = manifestBytes(root, dir);
  if (data === null) return none;
  try {
    const m = json.unmarshal(data, keysSchema) as {
      jest: json.AnyValue;
      mocha: json.AnyValue;
    };
    return {
      jest: m.jest !== null,
      mocha: m.mocha instanceof Map ? m.mocha : null,
    };
  } catch {
    return none;
  }
}

const mainSchema: json.Schema = {
  kind: "struct",
  type: 'struct { Main string "json:\\"main\\"" }',
  fields: [{ name: "main", schema: { kind: "string" } }],
};

// readMain reads the `main` field of the package's manifest. A manifest that
// is missing, not JSON or without a string `main` has none ("").
export function readMain(root: string, dir: string): string {
  const data = manifestBytes(root, dir);
  if (data === null) return "";
  try {
    return (json.unmarshal(data, mainSchema) as { main: string }).main;
  } catch {
    return "";
  }
}

const rawMap: json.Schema = {
  kind: "map",
  type: "map[string]json.RawMessage",
  elem: { kind: "raw" },
};

const dependenciesSchema: json.Schema = {
  kind: "struct",
  type: 'struct { Dependencies map[string]json.RawMessage "json:\\"dependencies\\""; DevDependencies map[string]json.RawMessage "json:\\"devDependencies\\"" }',
  fields: [
    { name: "dependencies", schema: rawMap },
    { name: "devDependencies", schema: rawMap },
  ],
};

// readMochaDependency says whether the package's manifest lists `mocha`
// under `dependencies` or `devDependencies`. A manifest that is missing or
// not JSON counts as no.
function readMochaDependency(root: string, dir: string): boolean {
  const data = manifestBytes(root, dir);
  if (data === null) return false;
  try {
    const m = json.unmarshal(data, dependenciesSchema) as {
      dependencies: Map<string, unknown> | null;
      devDependencies: Map<string, unknown> | null;
    };
    return (
      (m.dependencies?.has("mocha") ?? false) ||
      (m.devDependencies?.has("mocha") ?? false)
    );
  } catch {
    return false;
  }
}

// usesMocha is the one decision "the package uses Mocha": its test command
// runs Mocha, or `mocha` is a dependency or devDependency, or a `.mocharc.*`
// file sits in the package root, or the manifest has a `mocha` key. It holds however the test script is
// written, also when the script is one the tool does not run.
export function usesMocha(p: Package): boolean {
  if (p.tests !== null) {
    for (const s of p.tests.suites) if (s.runner === RunnerMocha) return true;
  }
  return p.mochaDependency || p.mochaKey || mochaConfigName(p) !== "";
}

export function mochaConfigName(pkg: Package): string {
  const have = new Set<string>();
  for (const f of pkg.files) {
    if (!f.packageRel.includes("/")) have.add(f.packageRel);
  }
  for (const name of mochaConfigNames) if (have.has(name)) return name;
  return "";
}

// mochaOptionsWithValue are the Mocha options that take their value as the
// next word, so that the word is not read as a test file.
const mochaOptionsWithValue = new Set([
  "config",
  "c",
  "require",
  "r",
  "import",
  "reporter",
  "R",
  "reporter-option",
  "reporter-options",
  "O",
  "spec",
  "ui",
  "u",
  "timeout",
  "t",
  "slow",
  "s",
  "grep",
  "g",
  "fgrep",
  "f",
  "retries",
  "file",
  "ignore",
  "exclude",
  "extension",
  "node-option",
  "jobs",
  "j",
  "package",
  "watch-files",
  "watch-ignore",
]);

// MochaArg is one item of a Mocha command line: an option with its value, or
// a test file argument.
export interface MochaArg {
  // words are the words of the item as written: `--config x.js` is two
  // words, `--config=x.js` one.
  words: string[];
  // name is the option's name without dashes, empty for a test file.
  name: string;
  // value is the option's value, empty when it has none.
  value: string;
  // file is true for a positional word or a --spec option: it names the
  // files Mocha loads.
  file: boolean;
}

// parseMochaArgs splits Mocha arguments into options and test files. It
// knows which options take their value as the next word, so that the word
// is not taken for a file.
export function parseMochaArgs(args: readonly string[]): MochaArg[] {
  const out: MochaArg[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") {
      for (const rest of args.slice(i + 1)) {
        out.push({ words: [rest], name: "", value: rest, file: true });
      }
      return out;
    }
    if (!a.startsWith("-") || a === "-") {
      out.push({ words: [a], name: "", value: a, file: true });
      continue;
    }
    const [name, value, hasValue] = cut(a.replace(/^-+/, ""), "=");
    const item: MochaArg = { words: [a], name, value, file: false };
    if (!hasValue && mochaOptionsWithValue.has(name) && i + 1 < args.length) {
      i++;
      const next = args[i] ?? "";
      item.words = [...item.words, next];
      item.value = next;
    }
    item.file = name === "spec";
    out.push(item);
  }
  return out;
}

// MochaSelection is what a Mocha command line and config name as files:
// specs are positional words and --spec values (files, folders, globs),
// loaded the --require, --import and --file values.
class MochaSelection {
  specs: string[] = [];
  loaded: string[] = [];
  recursive = false;

  addArgs(args: readonly string[]): void {
    for (const a of parseMochaArgs(args)) {
      if (a.file) {
        this.specs.push(a.value);
      } else if (
        a.name === "require" ||
        a.name === "r" ||
        a.name === "import" ||
        a.name === "file"
      ) {
        this.loaded.push(a.value);
      } else if (a.name === "recursive") {
        this.recursive = true;
      }
    }
  }

  // addConfig reads the keys of a JSON or YAML Mocha config that name files.
  // Configs written as JavaScript are not read.
  addConfig(data: Uint8Array, name: string): void {
    let cfg: Map<string, unknown> | null;
    try {
      if (name.endsWith(".json") || name.endsWith(".jsonc")) {
        cfg = json.unmarshal(data, {
          kind: "map",
          type: "map[string]interface {}",
          elem: { kind: "any" },
        }) as Map<string, unknown> | null;
      } else if (name.endsWith(".yaml") || name.endsWith(".yml")) {
        cfg = yaml.unmarshal(data, {
          kind: "map",
          type: "map[string]interface {}",
          key: { kind: "string" },
          elem: { kind: "any" },
        }) as Map<string, unknown> | null;
      } else {
        return;
      }
    } catch {
      return;
    }
    this.addKeys(cfg);
  }

  // addKeys reads the keys of a decoded config, a file's or the `mocha` key
  // of the manifest.
  addKeys(cfg: ReadonlyMap<string, unknown> | null): void {
    const get = (k: string) => cfg?.get(k);
    appendAll(this.specs, stringsOf(get("spec")));
    for (const k of ["require", "import", "file"]) {
      appendAll(this.loaded, stringsOf(get(k)));
    }
    if (get("recursive") === true) this.recursive = true;
  }
}

// loadedByMocha returns the project paths of the files Mocha loads in a
// package, as far as its command line and config say: test files by path,
// folder or glob, and the files it requires first. A file name that cannot
// be resolved from the text alone, such as a module name, loads nothing
// here. tooComplex says that a pattern had more brace choices than
// MaxBracePatterns and named nothing.
function loadedByMocha(
  root: string,
  dir: string,
  pkg: Package,
  suite: Suite,
): { files: string[]; tooComplex: boolean } {
  const sel = new MochaSelection();
  sel.addArgs(suite.args);
  const name = mochaConfigName(pkg);
  if (name !== "") {
    // Go reads the config with a plain os.ReadFile (testfiles.go:268); the
    // port reads it as the build step rules do (hardening beyond Go). A
    // config that cannot be read names nothing.
    const data = readRegular(root, joinPath(dir, name));
    if (data !== null) sel.addConfig(data, name);
  }
  if (pkg.mochaKey) sel.addKeys(readManifestKeys(root, dir).mocha);
  const rels = pkg.files.map((f) => f.packageRel);
  const files: string[] = [];
  let tooComplex = false;
  const budget = new BraceBudget();
  const add = (found: SpecMatch) => {
    tooComplex ||= found.tooComplex;
    for (const rel of found.files) {
      files.push(pkg.path === "." ? rel : pkg.path + "/" + rel);
    }
  };
  for (const spec of sel.specs) {
    add(matchSpec(rels, spec, sel.recursive, false, budget));
  }
  for (const n of sel.loaded) {
    add(matchSpec(rels, n, false, true, budget));
  }
  return { files, tooComplex };
}

// SpecMatch is what a Mocha file argument names: the package files, and
// whether its brace groups were too many to expand.
interface SpecMatch {
  files: string[];
  tooComplex: boolean;
}

export const mochaExtensions = new Set([".js", ".cjs", ".mjs"]);

// matchSpec returns the package files a Mocha file argument names. A path
// that does not exist and has no wildcard names nothing. A folder names the
// JavaScript files directly inside it, or at any depth when recursive. A
// required file may leave out its extension.
function matchSpec(
  rels: readonly string[],
  spec0: string,
  recursive: boolean,
  withExtension: boolean,
  budget: BraceBudget,
): SpecMatch {
  const spec = clean(spec0.startsWith("./") ? spec0.slice(2) : spec0);
  if (spec === "." || isAbs(spec) || spec === ".." || spec.startsWith("../")) {
    return { files: [], tooComplex: false };
  }
  const out: string[] = [];
  const expansion = expandBraces(spec, budget);
  for (const pat of expansion.patterns) {
    if (/[*?[]/.test(pat)) {
      const parts = pat.split("/");
      for (const rel of rels) {
        if (globMatch(parts, rel.split("/"))) out.push(rel);
      }
      continue;
    }
    let exact = false;
    for (const rel of rels) {
      if (rel === pat) {
        out.push(rel);
        exact = true;
      }
    }
    if (exact) continue;
    for (const rel of rels) {
      const e = ext(rel);
      if (
        withExtension &&
        mochaExtensions.has(e) &&
        rel.slice(0, rel.length - e.length) === pat
      ) {
        out.push(rel);
      } else if (rel.startsWith(pat + "/") && mochaExtensions.has(e)) {
        if (recursive || !rel.slice(pat.length + 1).includes("/")) {
          out.push(rel);
        }
      }
    }
  }
  return { files: out, tooComplex: expansion.tooMany };
}

// MaxBracePatterns is how many patterns the brace groups of one test file
// pattern may expand to. A pattern that would give more matches nothing, and
// the package Context gets the Limitation tooComplexCode.
export const MaxBracePatterns = 1024;

// maxBraceWork caps the characters expandBraces scans and copies for one
// pattern, so that a long pattern of single-choice groups (`{a}{a}…`), which
// expands to one pattern only after as many steps as it has groups, cannot
// take quadratic time. A real pattern of 1,024 results needs far less.
const maxBraceWork = 8_000_000;

// tooComplexCode is the reason code of the Limitation of a test script
// whose test file patterns were not expanded.
export const tooComplexCode = "test_file_patterns_too_complex";

// tooComplexMessage is its fixed text.
export const tooComplexMessage =
  "the test file patterns of a test script expand to more than 1,024 patterns and were not used to find test files";

// BraceExpansion is the result of expandBraces: the patterns, or none and
// tooMany when the groups expand to more than MaxBracePatterns of them.
export interface BraceExpansion {
  patterns: string[];
  tooMany: boolean;
}

// BraceBudget is what the brace groups of the file arguments of one script
// step may still expand to: MaxBracePatterns patterns and maxBraceWork
// characters in all, not per argument. An argument that runs the budget out
// and every later argument with a brace group name nothing; the arguments
// before them are expanded as written.
export class BraceBudget {
  patternsLeft = MaxBracePatterns;
  workLeft = maxBraceWork;
  exhausted = false;
}

// expandBraces expands every {a,b} group of a pattern, leftmost group slowest
// and the choices of a group in the order they are written. It works through
// a list of patterns that still hold a group, never recurses, and gives up
// once it has more than MaxBracePatterns results. Several calls with one
// budget share that limit; without a budget the pattern has its own.
export function expandBraces(
  p: string,
  budget: BraceBudget = new BraceBudget(),
): BraceExpansion {
  // A pattern without a group is no expansion and costs nothing.
  if (firstGroup(p) === null) return { patterns: [p], tooMany: false };
  if (budget.exhausted) return { patterns: [], tooMany: true };
  const patterns: string[] = [];
  const work: string[] = [p];
  const giveUp = (): BraceExpansion => {
    budget.exhausted = true;
    return { patterns: [], tooMany: true };
  };
  while (work.length > 0) {
    const cur = work.pop() ?? "";
    budget.workLeft -= cur.length;
    if (budget.workLeft < 0) return giveUp();
    const group = firstGroup(cur);
    if (group === null) {
      patterns.push(cur);
      budget.patternsLeft--;
      if (budget.patternsLeft < 0) return giveUp();
      continue;
    }
    const { open, close, commas } = group;
    const ends = [...commas, close];
    // The first choice is expanded first, so it goes on the list last.
    for (let i = ends.length - 1; i >= 0; i--) {
      const start = i === 0 ? open + 1 : (ends[i - 1] ?? 0) + 1;
      work.push(
        cur.slice(0, open) + cur.slice(start, ends[i]) + cur.slice(close + 1),
      );
    }
  }
  return { patterns, tooMany: false };
}

// firstGroup finds the first balanced {…} group of a pattern with the
// positions of its braces and of its top-level commas, or null when there is
// none. A `{` that is never closed makes the rest of the pattern plain text.
function firstGroup(
  p: string,
): { open: number; close: number; commas: number[] } | null {
  const open = p.indexOf("{");
  if (open < 0) return null;
  let depth = 0;
  const commas: number[] = [];
  for (let i = open; i < p.length; i++) {
    switch (p[i]) {
      case "{":
        depth++;
        break;
      case "}":
        depth--;
        if (depth === 0) return { open, close: i, commas };
        break;
      case ",":
        if (depth === 1) commas.push(i);
        break;
    }
  }
  return null;
}
