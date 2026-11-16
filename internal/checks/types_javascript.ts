import type {
  Context,
  FileClass,
  Package,
  Project,
} from "../discovery/discovery.ts";
import type { Unsupported } from "../discovery/testcommand.ts";
import type { CheckId } from "./catalog.ts";
import { isTypeScript } from "../discovery/discovery.ts";
import type { ContainerResult } from "../docker/driver.ts";
import { marshalAny } from "../gocompat/marshal_any.ts";
import { clean, dir as pathDir, join } from "../gocompat/path.ts";
import {
  compareBytes,
  sortStrings,
  toLower,
  trimRight,
  trimSpace,
} from "../gocompat/strings.ts";
import { goString } from "../gocompat/utf8.ts";
import {
  type Applicability,
  Applicable,
  ConfidenceSuspected,
  type Finding,
  type Limitation,
  NotApplicable,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
  type ToolRef,
} from "../resultset/types.ts";
import { newArtifact, newLimitation, newMetric } from "../resultset/zero.ts";
import { DefaultNodeMajor, nodeImage, VariantDebian } from "../toolset/node.ts";
import { npmTool } from "../toolset/npmtools.ts";
import { imageRef } from "../toolset/toolset.ts";
import { MountPath, ToolBin } from "../toolvolume/toolvolume.ts";
import { type Check, register, unsupportedResult } from "./check.ts";
import { cutList } from "./cut_text.ts";
import { redactedTail } from "./cut_redacted.ts";
import { packageRel } from "./eslint_run.ts";
import { isJavaScript } from "./javascript_files.ts";
import { failedToRun, toolsetUnavailable } from "./helper_result.ts";
import type { Input, Result } from "./input.ts";
import { packageInstallID, workMount, workPath } from "./install_support.ts";
import { regularSize } from "./readcap.ts";
import { rawJSON, repoFinding } from "./repo_findings.ts";
import { unreadableResult, tooLargeResult } from "./tool_output.ts";
import { atoiClamped } from "../gocompat/strconv.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import { examinesFileClass } from "./file_class_table.ts";

export const typesJavascriptID = "types.javascript";

// typesJavascript lets TypeScript 7 check the JavaScript of a package, in the
// basic profile: JSDoc and inference, with `strict` and `noImplicitAny` off. It
// shows contract errors that the project never promised to be free of, so
// every error is a warning and never a Gate.
//
// TypeScript runs from the toolset volume on the toolset's own Node image, like
// ESLint, and reads the package's installed dependencies in the Working copy,
// which it mounts read-only. The tsconfig is ours: it is written next to the
// helper files outside the Working copy, so that nothing in the project, not
// even a tsconfig.json or jsconfig.json for its editor, changes what is
// measured and nothing is written to the project's folder.
//
// TypeScript files in the package's Source code (.ts, .tsx, .mts, .cts) are
// checked together with the JavaScript, with the same profile, so a mostly
// JavaScript package with a few TypeScript files is measured like any other.
// The exception is a package whose Discovery says it needs a build step and
// that has TypeScript sources: the JavaScript that runs is a build product
// there, and the Check is unsupported with the reason, like syntax.parse.
// Because the project's own tsconfig is not read, errors that only exist for
// that reason (path aliases, project references, custom lib settings) are
// counted, and a Limitation names the likely cause when they are a flood.
export const typesJavascript: Check = {
  applicability(_p, c) {
    return typesApplicability(c);
  },

  unsupported: typesCheckUnsupported,

  /**
   * Prerequisites is the install, except for a package that is unsupported
   * whatever the install does.
   */
  prerequisites(c) {
    return typesPrerequisites(c);
  },

  usesWorkingCopy() {
    return true;
  },

  /** Images tells the engine which image the run will use. */
  images(c) {
    return typesImages(c);
  },

  /** UsesToolset says that TypeScript comes from the toolset volume. */
  usesToolset(c) {
    return typesRunnable(c);
  },

  run: runTypesJavascript,
};

register(typesJavascriptID, typesJavascript);

/** typesIsDeclaration says whether a file only declares types for JavaScript. */
export function typesIsDeclaration(rel: string): boolean {
  return (
    rel.endsWith(".d.ts") || rel.endsWith(".d.mts") || rel.endsWith(".d.cts")
  );
}

/**
 * typesCandidate says whether the Check gives a file to TypeScript:
 * JavaScript, TypeScript (.tsx parses because the generated config sets jsx)
 * and declaration files. JSX in .jsx files is not given.
 */
export function typesCandidate(rel: string): boolean {
  return typesIsDeclaration(rel) || isJavaScript(rel) || isTypeScript(rel);
}

/**
 * typesApplicability explains why the Check cannot or need not run in a
 * Context. A Context that has JavaScript gives Applicable and no reason; a
 * package that cannot be checked is Applicable too, and typesCheckUnsupported
 * gives its status, as for the other Checks that need the install.
 */
export function typesApplicability(c: Context): [Applicability, string] {
  if (c.package === null) {
    return [
      NotApplicable,
      "types.javascript examines packages, and this is the project Context",
    ];
  }
  for (const f of c.package.files) {
    if (
      examinesFileClass(typesJavascriptID, f.class) &&
      typesCandidate(f.packageRel)
    ) {
      return [Applicable, ""];
    }
  }
  return [
    NotApplicable,
    "the package's Source code has no .js, .cjs, .mjs, .ts, .tsx, .mts or .cts files",
  ];
}

/**
 * typesUnsupportedIn is why the Checks that give the package's files to
 * TypeScript cannot examine it: the package cannot be installed, or it needs
 * a build step and has TypeScript files in its Source code.
 */
export function typesUnsupportedIn(c: Context): Unsupported | null {
  if (c.package === null) {
    return null;
  }
  const u = c.package.installUnsupported;
  if (u !== null) {
    return u;
  }
  const [code, reason] = typesUnsupported(c.package);
  return code === "" ? null : { code, reason };
}

/** typesCheckUnsupported is typesUnsupportedIn as the Checks' unsupported method. */
export function typesCheckUnsupported(
  _p: Project,
  c: Context,
): Unsupported | null {
  return typesUnsupportedIn(c);
}

/**
 * typesUnsupported returns the reason code and reason when the package needs
 * a build step and has TypeScript files in its Source code. Discovery decides
 * what needs a build step (a Babel or bundler config, or a tsconfig.json that
 * emits next to TypeScript sources); a tsconfig.json only for the editor does
 * not.
 */
export function typesUnsupported(
  pkg: Package,
): [code: ReasonCode | "", reason: string] {
  if (pkg.buildStepReason === "") {
    return ["", ""];
  }
  const ts = sortStrings(
    pkg.files
      .filter(
        (f) =>
          examinesFileClass(typesJavascriptID, f.class) &&
          isTypeScript(f.packageRel),
      )
      .map((f) => f.path),
  );
  if (ts.length === 0) {
    return ["", ""];
  }
  return [
    "build_step_required",
    `the package needs a build step before its JavaScript can run (${pkg.buildStepReason}), so its TypeScript sources (${cutList(ts, 3).join(", ")}) are not checked`,
  ];
}

// --- what lint.typed shares with types.javascript (Go: types_javascript.go) ---
// The Check's own run and its interpretation arrive with ticket 22; these are
// the parts lint.typed needs: the files, the generated tsconfig, the reading of
// tsc's output and the rules about errors that a missing project tsconfig
// causes.

/** typesConfigPath is where the generated tsconfig lies in the container. */
export const typesConfigPath = "/jspf/tsconfig.json";

/**
 * typesMaxFindings caps the Findings of one package, so that a large untyped
 * codebase cannot turn the Report into noise. The cut is reported.
 */
export const typesMaxFindings = 2000;

// The rule of the Limitation project_tsconfig_not_used, for types.javascript,
// types.strictness and lint.typed alike (projectTsconfigNotUsed): the Check
// most likely ran without the project's tsconfig when at least
// tsconfigHintMin errors are resolution errors and they are at least 1 in
// tsconfigHintShare of all type errors, or when at least tsconfigHintFlood of
// them are resolution errors whatever their share. The README states the rule
// with these numbers.
export const tsconfigHintMin = 3;
export const tsconfigHintShare = 2;
export const tsconfigHintFlood = 20;

/**
 * typesResolutionCodes are the TS codes of errors that a missing project
 * tsconfig causes: a module, namespace or global that TypeScript cannot find
 * because it does not see the project's path aliases, project references,
 * custom lib or types settings, or an extension rule of the project's module
 * settings. Plain type mismatches, and unknown names in the code itself
 * (TS2304), are not among them.
 */
export const typesResolutionCodes = new Set([
  "TS2307",
  "TS2792", // cannot find module
  "TS2834",
  "TS2835", // relative import needs an explicit extension
  "TS2503", // cannot find namespace
  "TS2580",
  "TS2581",
  "TS2582", // missing @types: node, jQuery, test runner
  "TS2591",
  "TS2592",
  "TS2593",
  "TS2583",
  "TS2584", // missing lib: Promise, console, ...
]);

/** typesRunnable says whether the Check starts a container in the Context. */
export function typesRunnable(c: Context): boolean {
  const [app, reason] = typesApplicability(c);
  return app === Applicable && reason === "" && typesUnsupportedIn(c) === null;
}

/**
 * typesPrerequisites is the install, except for a package that is unsupported
 * whatever the install does.
 */
export function typesPrerequisites(c: Context): string[] {
  if (c.package !== null && typesUnsupported(c.package)[1] !== "") {
    return [];
  }
  return [packageInstallID];
}

/** typesImages tells the engine which image the type Checks will use. */
export function typesImages(c: Context): string[] {
  return typesRunnable(c) ? [typesImage()] : [];
}

/** typesImage is the toolset's own Node image, which TypeScript and ESLint run on. */
export function typesImage(): string {
  const img = nodeImage(DefaultNodeMajor, VariantDebian);
  if (img === undefined) {
    throw new Error("the pinned default Node image is missing");
  }
  return imageRef(img);
}

/**
 * typesTargets lists the files of the package's Source code that TypeScript is
 * given, relative to the package folder and sorted. Only regular files count,
 * so a link in the project never leads out of the Snapshot.
 */
export function typesTargets(input: Input): string[] {
  return targetsOfClass(input, typesJavascriptID, "source");
}

/**
 * targetsOfClass lists the regular files of a File class that TypeScript can
 * read, relative to the package folder and sorted, for the Check that the
 * table of File classes (file_class_table.ts) lets examine that class.
 */
export function targetsOfClass(
  input: Input,
  id: CheckId,
  class_: FileClass,
): string[] {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("the type Checks examine packages");
  }
  const out: string[] = [];
  for (const f of pkg.files) {
    if (
      f.class !== class_ ||
      !examinesFileClass(id, class_) ||
      !typesCandidate(f.packageRel)
    ) {
      continue;
    }
    if (
      regularSize(input.snapshotDir, packageRel(input, f.packageRel)) ===
      undefined
    ) {
      continue;
    }
    out.push(f.packageRel);
  }
  return sortStrings(out);
}

/**
 * tsTarget is the ECMAScript target that matches a Node version, from the
 * language level its V8 supports. An unknown version gets the default Node's.
 */
export function tsTarget(node: string): string {
  const m = /^[0-9]*/.exec(node);
  const digits = m?.[0] ?? "";
  // strconv.Atoi: no digits or more than int64 is an error.
  const major =
    digits !== "" && BigInt(digits) <= (1n << 63n) - 1n
      ? Number(digits)
      : undefined;
  if (major === undefined || major >= 24) {
    return "es2024";
  }
  if (major >= 20) {
    return "es2023";
  }
  if (major >= 18) {
    return "es2022";
  }
  if (major >= 16) {
    return "es2021";
  }
  if (major >= 14) {
    return "es2020";
  }
  return "es2019";
}

/**
 * typesTsconfig builds the tsconfig of the run: the basic profile, with the
 * files as literal absolute paths in the Working copy. Types come from the
 * package's own node_modules, folder by folder up to the Working copy, and then
 * from the toolset, so that @types/node and @types/mocha fill in only where the
 * project lacks them.
 */
export function typesTsconfig(
  files: readonly string[],
  pkgPath: string,
  nodeVersion: string,
  mocha: boolean,
): string {
  return typesTsconfigFor(files, pkgPath, nodeVersion, mocha, false);
}

/**
 * typesTsconfigFor is typesTsconfig with `strict` and `noImplicitAny` on or
 * off. types.strictness runs both profiles over the same files and settings.
 * It returns Go's MarshalIndent of the document, without a trailing newline.
 */
export function typesTsconfigFor(
  files: readonly string[],
  pkgPath: string,
  nodeVersion: string,
  mocha: boolean,
  strict: boolean,
): string {
  let folder = workMount;
  if (pkgPath !== ".") {
    folder += "/" + pkgPath;
  }
  const roots: string[] = [];
  for (let d = folder; ; d = pathDir(d)) {
    roots.push(d + "/node_modules/@types");
    if (d === workMount) {
      break;
    }
  }
  roots.push(ToolBin + "/@types");

  const types = ["node"];
  if (mocha) {
    types.push("mocha");
  }
  return marshalAny(
    new Map<string, unknown>([
      [
        "compilerOptions",
        new Map<string, unknown>([
          ["allowJs", true],
          ["checkJs", true],
          ["noEmit", true],
          ["strict", strict],
          ["noImplicitAny", strict],
          // Nothing is emitted; "preserve" lets .tsx files parse without a
          // JSX runtime module.
          ["jsx", "preserve"],
          // require('./schema') that Node resolves to schema.json is not a
          // missing module. JSON files are never listed in "files".
          ["resolveJsonModule", true],
          ["module", "nodenext"],
          ["target", tsTarget(nodeVersion)],
          ["skipLibCheck", true],
          ["types", types],
          ["typeRoots", roots],
        ]),
      ],
      ["files", files.map((f) => folder + "/" + f)],
    ]),
    { indent: "  " },
  );
}

/**
 * TscDiagnostic is one line of `tsc --pretty false` output with the lines
 * that continue it.
 */
export interface TscDiagnostic {
  /** path is as printed: relative to the folder tsc ran in. */
  path: string;
  line: number;
  column: number;
  /** category is "error", "warning" or "message". */
  category: string;
  /** code is "TS2345". */
  code: string;
  message: string;
}

// Go's `.` matches every character but a newline, and a line holds none.
const tscFileDiagnostic =
  /^([^\n]+?)\(([0-9]+),([0-9]+)\): (error|warning|message) (TS[0-9]+): ([^\n]*)$/;
const tscGlobalDiagnostic = /^(?:error|warning) TS[0-9]+: [^\n]*$/;

/**
 * parseTSC reads the text output of tsc. A diagnostic without a file, which is
 * a problem with the configuration or the run, goes into global as it was
 * printed.
 */
export function parseTSC(out: string): {
  diags: TscDiagnostic[];
  global: string[];
} {
  const diags: TscDiagnostic[] = [];
  const global: string[] = [];
  // last is the index of the diagnostic that continuation lines belong to, -2
  // for a global one.
  let last = -1;
  for (let line of out.split("\n")) {
    line = trimRight(line, "\r");
    if (trimSpace(line) === "") {
      continue;
    }
    // A line that holds the position and code form is a diagnostic wherever
    // its path starts: a file name may begin with a space. Every other line
    // that starts with white space continues the message before it.
    const m = tscFileDiagnostic.exec(line);
    if (m !== null) {
      diags.push({
        path: m[1] ?? "",
        line: atoiClamped(m[2] ?? "0"),
        column: atoiClamped(m[3] ?? "0"),
        category: m[4] ?? "",
        code: m[5] ?? "",
        message: m[6] ?? "",
      });
      last = diags.length - 1;
    } else if (line.startsWith(" ") || line.startsWith("\t")) {
      const text = trimSpace(line);
      const d = last >= 0 ? diags[last] : undefined;
      if (d !== undefined) {
        d.message += "\n" + text;
      } else if (last === -2) {
        const i = global.length - 1;
        global[i] = (global[i] ?? "") + "\n" + text;
      }
    } else if (tscGlobalDiagnostic.test(line)) {
      global.push(line);
      last = -2;
    } else {
      last = -1;
    }
  }
  return { diags, global };
}

// A line that talks about a diagnostic but that neither pattern above reads,
// such as tsc's pretty format or a line cut off in the middle.
const tscDiagnosticMention = /\b(?:error|warning) TS[0-9]+/;
// eslint-disable-next-line no-control-regex -- the escape sequences of tsc's pretty format
const ansiEscape = /\u001b\[[0-9;]*m/g;

/**
 * tscUnreadable says why the text of a tsc run cannot be read, or returns ""
 * when it can. tsc documents its exit code (1 or 2 when it reported errors)
 * and the line format of its diagnostics, and a run that exited with errors
 * must show at least one diagnostic in that format. So output is unreadable
 * when
 *   - tsc exited with 1 or 2 and printed text but no diagnostic that is read
 *     (a changed format, plain text), or
 *   - a line mentions a diagnostic that neither format reads (a line cut off,
 *     the pretty format between readable lines).
 * A run that printed nothing is a silent failure and a crash another exit
 * code; both stay the tool failures they are, and nothing is said of them
 * here. The summary holds fixed words only.
 */
export function tscUnreadable(
  stdout: string,
  parsed: { diags: readonly unknown[]; global: readonly unknown[] },
  exit: number,
): string {
  if (exit < 1 || exit > 2) {
    return "";
  }
  if (
    parsed.diags.length === 0 &&
    parsed.global.length === 0 &&
    trimSpace(stdout) !== ""
  ) {
    return "it printed text that is not a diagnostic in the format tsc documents";
  }
  for (let line of stdout.split("\n")) {
    line = trimRight(line, "\r");
    if (line.startsWith(" ") || line.startsWith("\t")) {
      continue;
    }
    if (
      tscDiagnosticMention.test(line.replace(ansiEscape, "")) &&
      !tscFileDiagnostic.test(line) &&
      !tscGlobalDiagnostic.test(line)
    ) {
      return "it printed a diagnostic in another format than tsc documents";
    }
  }
  return "";
}

const tscCannotFindModule = /^Cannot find module '([^']+)'/;

/**
 * typesNodeLoadsJSON says whether a TS2307 is only about a JSON file that Node
 * loads without the extension. resolveJsonModule lets TypeScript load a JSON
 * module only when the path names the file with its .json extension, so it
 * reports TS2307 for the extensionless form. The Check drops these before they
 * count as Findings or as resolution errors. A .js file or a directory with a
 * package.json is found by TypeScript first, so no error remains for those. It
 * returns the specifier and the JSON file that Node loads, relative to the
 * package folder.
 */
export function typesNodeLoadsJSON(
  input: Input,
  rel: string,
  d: TscDiagnostic,
): { specifier: string; resolvesTo: string } | null {
  if (d.code !== "TS2307") {
    return null;
  }
  const m = tscCannotFindModule.exec(d.message);
  const specifier = m?.[1];
  if (
    specifier === undefined ||
    !(specifier.startsWith("./") || specifier.startsWith("../"))
  ) {
    return null;
  }
  const dir = join(pathDir(rel), specifier);
  for (const candidate of [dir + ".json", join(dir, "index.json")]) {
    if (
      regularSize(input.snapshotDir, packageRel(input, candidate)) !== undefined
    ) {
      return { specifier, resolvesTo: candidate };
    }
  }
  return null;
}

/**
 * projectTsconfigNotUsed is the Limitation project_tsconfig_not_used, or none:
 * when resolution errors are at least tsconfigHintMin and at least half of the
 * total type errors, or at least tsconfigHintFlood, the Check
 * most likely ran without the project's own tsconfig. consequence ends the
 * message with what the cause means for the Check's results.
 */
export function projectTsconfigNotUsed(
  checkID: string,
  resolution: number,
  total: number,
  consequence: string,
): Limitation[] {
  const mostOfThem =
    resolution >= tsconfigHintMin && resolution * tsconfigHintShare >= total;
  if (!mostOfThem && resolution < tsconfigHintFlood) {
    return [];
  }
  return [
    newLimitation({
      reason_code: "project_tsconfig_not_used",
      check_id: checkID,
      message:
        `${String(resolution)} of ${String(total)} type errors say TypeScript cannot find a module, namespace or global type (TS2307 and similar). ` +
        "The likely cause is that the Check ran without the project's own tsconfig: path aliases, `paths`, project references, " +
        "a custom `lib` or `types` setting and project-specific global types are not known to it. " +
        consequence,
    }),
  ];
}

// --- the Check's own run (Go: types_javascript.go) ---

async function runTypesJavascript(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const pkg = input.pkg();
  const u = typesUnsupportedIn(input.context);
  if (u !== null) {
    return unsupportedResult(u);
  }
  if (input.toolsetVolume === "") {
    return toolsetUnavailable(input, "TypeScript");
  }
  const files = typesTargets(input);
  if (files.length === 0) {
    return { status: StatusCompleted };
  }
  const node = input.context.node?.version ?? "";
  const config = typesTsconfig(files, pkg.path, node, pkg.usesMocha());

  const res: Result = { status: StatusCompleted };
  res.command = [
    "node",
    ToolBin + "/typescript7/bin/tsc",
    "-p",
    typesConfigPath,
    "--pretty",
    "false",
  ];
  const docker = input.docker;
  if (docker === null) {
    // Go dereferenced the nil driver here and panicked.
    throw new Error("no Docker driver is configured");
  }
  let container: ContainerResult;
  try {
    container = await docker.runContainer(signal, {
      name: "types-" + toLower(input.context.id),
      image: typesImage(),
      cmd: res.command,
      workDir: workPath(pkg),
      network: input.network,
      mounts: [
        { volume: input.workVolume, path: workMount, readOnly: true },
        { volume: input.toolsetVolume, path: MountPath, readOnly: true },
      ],
      files: [
        { path: typesConfigPath, mode: 0o644, content: Buffer.from(config) },
      ],
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  if (container.oomKilled) {
    res.status = StatusToolError;
    res.reasonCode = "tsc_failed";
    res.reason =
      "tsc ran out of memory: " +
      redactedTail(input.redactor, goString(container.stderr), 400);
    return res;
  }
  const info: Result = {
    status: StatusCompleted,
    ...typesToolInfo(container.exitCode),
  };
  // Diagnostics of which tsc printed more than the limit are not all there.
  let out = tooLargeResult(
    info,
    typesJavascriptID,
    input.context.id,
    "tsc",
    "tsc",
    container,
  );
  if (out === undefined) {
    const text = goString(container.stdout);
    const parsed = parseTSC(text);
    const unreadable = tscUnreadable(text, parsed, container.exitCode);
    // Output that is not the diagnostics tsc documents says nothing about
    // the code: a tool problem, with the raw output kept.
    out =
      unreadable === ""
        ? interpretTypes(input, parsed.diags, parsed.global, container.exitCode)
        : unreadableResult(
            info,
            typesJavascriptID,
            input.context.id,
            "tsc",
            "tsc",
            container,
            unreadable,
          );
  }
  out.command = res.command;
  if (out.status === StatusToolError && out.reasonCode === "tsc_failed") {
    out.reason =
      (out.reason ?? "") +
      ": " +
      redactedTail(
        input.redactor,
        goString(container.stderr) + "\n" + goString(container.stdout),
        800,
      );
  }
  out.artifacts = [
    ...(out.artifacts ?? []),
    newArtifact({
      id: "tsconfig-" + input.context.id,
      path: `artifacts/${typesJavascriptID}/${input.context.id}-tsconfig.json`,
      media_type: "application/json",
      content: Buffer.from(config + "\n"),
    }),
  ];
  return out;
}

/**
 * typesJSONListMax caps the dropped errors that the list names; the rest is
 * counted.
 */
const typesJSONListMax = 50;

/**
 * DroppedJSONError is one TS2307 that the Check dropped because Node loads
 * the JSON file. Paths are project paths. The properties are in Go's field
 * order, which is the order of the artifact.
 */
interface DroppedJSONError {
  specifier: string;
  path: string;
  line: number;
  column: number;
  resolves_to: string;
}

/**
 * typesDroppedJSON reports what the JSON filter dropped, so that a reader
 * sees what was left out of the Findings: the count as a measurement, and the
 * list, cut at typesJSONListMax with the remainder counted, as an artifact. It
 * adds the list only when something was dropped.
 */
function typesDroppedJSON(
  input: Input,
  res: Result,
  dropped: DroppedJSONError[],
): void {
  res.metrics = [
    ...(res.metrics ?? []),
    newMetric({
      name: "json_modules_dropped",
      unit: "errors",
      value: dropped.length,
    }),
  ];
  if (dropped.length === 0) {
    return;
  }
  dropped.sort(
    (a, b) =>
      compareBytes(a.path, b.path) || a.line - b.line || a.column - b.column,
  );
  const listed =
    dropped.length > typesJSONListMax
      ? dropped.slice(0, typesJSONListMax)
      : dropped;
  const doc = marshalAny(
    {
      check: typesJavascriptID,
      context_id: input.context.id,
      note: 'TypeScript reported "Cannot find module" (TS2307) for these requires, but Node loads the JSON file named in resolves_to. The Check does not report them as Findings and does not count them in resolution_errors.',
      dropped: dropped.length,
      omitted: dropped.length - listed.length,
      errors: listed,
    },
    { indent: "  " },
  );
  res.artifacts = [
    ...(res.artifacts ?? []),
    newArtifact({
      id: "json-modules-dropped-" + input.context.id,
      path: `artifacts/${typesJavascriptID}/${input.context.id}-json-modules-dropped.json`,
      media_type: "application/json",
      content: Buffer.from(doc + "\n"),
    }),
  ];
}

/**
 * int64Of is the int that strconv.Atoi left for a number held in a double:
 * the clamped largest int64 is 2^63 as a double, and only it gets there.
 */
function int64Of(n: number): bigint {
  return n >= 2 ** 63 ? (1n << 63n) - 1n : BigInt(n);
}

/** tscDiagnosticJSON is Go's json.Marshal of a tscDiagnostic (no json tags). */
export function tscDiagnosticJSON(d: TscDiagnostic): string {
  return rawJSON([
    ["Path", d.path],
    ["Line", int64Of(d.line)],
    ["Column", int64Of(d.column)],
    ["Category", d.category],
    ["Code", d.code],
    ["Message", d.message],
  ]);
}

/** typesToolInfo is the Tool and the Context's tools of a run of tsc. */
function typesToolInfo(exit: number): Pick<Result, "tool" | "contextTools"> {
  const info: Pick<Result, "tool" | "contextTools"> = {};
  const tsc = npmTool("typescript");
  if (tsc !== undefined) {
    info.tool = { name: "tsc", version: tsc.version, exit_code: exit };
  }
  const refs: ToolRef[] = [];
  for (const name of ["typescript", "@types/node", "@types/mocha"]) {
    const tool = npmTool(name);
    if (tool !== undefined) {
      refs.push({
        name: tool.name,
        version: tool.version,
        digest: tool.integrity,
      });
    }
  }
  info.contextTools = refs;
  return info;
}

/**
 * interpretTypes turns tsc's diagnostics and exit code into the Result. tsc
 * exits with 0 for a clean run and 1 or 2 when it reported errors; anything
 * else, or a failure without a diagnostic, is a problem of the tool and not a
 * statement about the project. Only diagnostics in the files of the package's
 * Source code are reported: what an import pulls in from Test code, Test data
 * or outside the package is not what the Check examines.
 */
export function interpretTypes(
  input: Input,
  diags: readonly TscDiagnostic[],
  global: readonly string[],
  exit: number,
): Result {
  const res: Result = { status: StatusCompleted, ...typesToolInfo(exit) };
  if (exit < 0 || exit > 2) {
    res.status = StatusToolError;
    res.reasonCode = "tsc_failed";
    res.reason = `tsc exited with ${String(exit)}`;
    return res;
  }
  if (global.length > 0) {
    res.status = StatusToolError;
    res.reasonCode = "tsc_config_error";
    res.reason =
      "tsc reported a problem with the generated configuration: " +
      cutList(global, 3).join("; ");
    return res;
  }
  if (exit !== 0 && diags.length === 0) {
    res.status = StatusToolError;
    res.reasonCode = "tsc_failed";
    res.reason = `tsc exited with ${String(exit)} and reported no error`;
    return res;
  }

  const pkg = input.pkg();
  const source = new Set(typesTargets(input));
  let findings: Finding[] = [];
  const dropped: DroppedJSONError[] = [];
  for (const d of diags) {
    const rel = clean(d.path);
    if (d.category === "message" || !source.has(rel)) {
      continue;
    }
    const json = typesNodeLoadsJSON(input, rel, d);
    if (json !== null) {
      dropped.push({
        specifier: json.specifier,
        path: join(pkg.path, rel),
        line: d.line,
        column: d.column,
        resolves_to: join(pkg.path, json.resolvesTo),
      });
      continue;
    }
    const f = repoFinding(input, typesJavascriptID, {
      tool: "tsc",
      rule: d.code,
      level: "warning",
      path: join(pkg.path, rel),
      line: d.line,
      column: d.column,
      message: d.message,
      raw: tscDiagnosticJSON(d),
    });
    // The basic profile still has false positives: dynamic patterns and
    // dependencies without types.
    f.confidence = ConfidenceSuspected;
    findings.push(f);
  }
  // Errors that only exist because the generated config cannot see the
  // project's own: counted before the cut, and a Limitation when they are a
  // flood. The Findings stay in the Report.
  let resolution = 0;
  for (const f of findings) {
    if (f.rule_id !== null && typesResolutionCodes.has(f.rule_id)) {
      resolution++;
    }
  }
  res.metrics = [
    newMetric({
      name: "resolution_errors",
      unit: "errors",
      value: resolution,
    }),
  ];
  typesDroppedJSON(input, res, dropped);
  res.limitations = [
    ...projectTsconfigNotUsed(
      typesJavascriptID,
      resolution,
      findings.length,
      "Treat these Findings with care.",
    ),
  ];
  if (findings.length > typesMaxFindings) {
    res.limitations.push(
      newLimitation({
        reason_code: "findings_cut",
        check_id: typesJavascriptID,
        message: `The Report keeps the first ${String(typesMaxFindings)} type errors; ${String(findings.length - typesMaxFindings)} more were found and are left out.`,
      }),
    );
    findings = findings.slice(0, typesMaxFindings);
    res.status = StatusPartial;
    res.reasonCode = "check_could_not_run_on_some_files";
    res.reason =
      "some type errors are missing from this Check; see the Limitations";
  }
  res.findings = findings;
  return res;
}
