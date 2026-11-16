// modules.cycles runs dependency-cruiser from the toolset volume on the
// JavaScript and TypeScript files of a package (the toolset's own TypeScript
// reads the TypeScript ones), after the install, with a rule file of our own:
// the project's dependency-cruiser configuration is never read. The two rules
// are no-circular and not-to-dev-dep. Their hits are warnings and never
// Gates. Imports the cruiser cannot resolve, such as path aliases that only a
// bundler knows, can hide a cycle, and are listed as a Limitation (Go:
// modules_cycles.go).
import { readFileSync } from "node:fs";
import { join as osJoin } from "node:path";

import type { Context } from "../discovery/discovery.ts";
import { type FileClass, TestCode } from "../discovery/discovery.ts";
import { readManifest } from "../discovery/manifest.ts";
import type { ContainerResult } from "../docker/driver.ts";
import { appendAll } from "../gocompat/append.ts";
import { quoteJSONString } from "../gocompat/json.ts";
import { ext, join } from "../gocompat/path.ts";
import { compareBytes, sortStrings } from "../gocompat/strings.ts";
import { type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  Applicable,
  ConfidenceConfirmed,
  ConfidenceLikely,
  type Finding,
  KindDefect,
  type Limitation,
  NotApplicable,
  MaxTrustedTextBytes,
  SeverityWarning,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
} from "../resultset/types.ts";
import { newFinding, newLimitation } from "../resultset/zero.ts";
import { ToolBin } from "../toolvolume/toolvolume.ts";
import { type Check, register, unsupportedResult } from "./check.ts";
import { installUnsupported } from "./unsupported.ts";
import { cutList } from "./cut_text.ts";
import {
  cutFindings,
  cutLocations,
  joinUpToSize,
  partialForCapped,
} from "./cut_findings.ts";
import { fileListHelper } from "./file_list_tool.ts";
import {
  failedToRun,
  helperFailed,
  toolsetUnavailable,
} from "./helper_result.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import {
  shownCommand,
  shownGlobbedPath,
  shownPath,
  shownSpecifier,
} from "./shown_text.ts";
import {
  entryPointsLookedFor,
  productionEntryPoints,
  reachedFrom,
} from "./modules_entrypoints.ts";
import {
  deploymentEntryPoints,
  processFileReader,
  projectDeploymentCommands,
  type StartedEntry,
  startScriptEntryPoints,
} from "./modules_entrypoints_deploy.ts";
import type { UnresolvedStart } from "./start_command.ts";
import { redactedQuotedTitle } from "./cut_redacted.ts";
import { packageInstallID, workPath } from "./install_support.ts";
import { workingCopyToolContainer, toolRun } from "./quality_unused.ts";
import { regularSize } from "./readcap.ts";
import {
  requireShape,
  shape,
  ToolOutputs,
  UnreadableOutput,
  unreadableResult,
  tooLargeResult,
} from "./tool_output.ts";
import { ruleCircularImport } from "./names.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import { examinesFileClass } from "./file_class_table.ts";
import { defaultNodeImageRef } from "../toolset/node.ts";

export const cyclesID = "modules.cycles";

const cruiseScript = readFileSync(new URL("js/depcruise.js", import.meta.url));
const cruiseRules = readFileSync(
  new URL("config/depcruise.json", import.meta.url),
);

export const cycles: Check = {
  applicability(_p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "modules.cycles examines packages, and this is the project Context",
      ];
    }
    const [targets, held] = cruiseTargets(c);
    if (targets.length + held.length === 0) {
      return [
        NotApplicable,
        "the package has no JavaScript or TypeScript files in Source code or Test code",
      ];
    }
    return [Applicable, ""];
  },

  unsupported: installUnsupported,

  prerequisites() {
    return [packageInstallID];
  },

  usesWorkingCopy() {
    return true;
  },

  /** images tells the engine which image run will use. */
  images(c) {
    return cyclesImages(c);
  },

  /** usesToolset says that dependency-cruiser comes from the toolset volume. */
  usesToolset(c) {
    return cyclesImages(c).length > 0;
  },

  run: runCycles,
};

register(cyclesID, cycles);

function cyclesImages(c: Context): string[] {
  if (c.package?.installUnsupported !== null) {
    return [];
  }
  const [targets, held] = cruiseTargets(c);
  if (targets.length + held.length === 0) {
    return [];
  }
  return [defaultNodeImageRef()];
}

/** isJavaScript says whether a file name has a JavaScript extension. */
function isJavaScript(rel: string): boolean {
  switch (ext(rel)) {
    case ".js":
    case ".cjs":
    case ".mjs":
    case ".jsx":
      return true;
  }
  return false;
}

/**
 * isTypeScript says whether a file name has a TypeScript extension:
 * dependency-cruiser reads these files with the TypeScript of the toolset.
 */
export function isTypeScript(rel: string): boolean {
  switch (ext(rel)) {
    case ".ts":
    case ".mts":
    case ".cts":
    case ".tsx":
      return true;
  }
  return false;
}

/** cruiseClass says whether a file of the File class is cruised. */
function cruiseClass(fileClass: FileClass, rel: string): boolean {
  if (!examinesFileClass(cyclesID, fileClass)) {
    return false;
  }
  // JavaScript test code is not production code (see cruiseTargets).
  return isTypeScript(rel) || (fileClass !== TestCode && isJavaScript(rel));
}

/**
 * globCharacters are the characters with which dependency-cruiser would read
 * a file name as a glob; a file that has one is not passed at all. The names
 * come from the project.
 */
export const globCharacters = /[*?[\]{}()!\\]/;

/**
 * cruiseTargets returns the package-relative files to cruise, sorted, and the
 * ones held back because their names read as globs. They are the JavaScript
 * files of Source code and the TypeScript files of Source code and of Test
 * code. JavaScript test code is not production code, and Test data and Build
 * output are not the project's own.
 */
export function cruiseTargets(c: Context): [targets: string[], held: string[]] {
  const targets: string[] = [];
  const held: string[] = [];
  for (const f of c.package?.files ?? []) {
    if (!cruiseClass(f.class, f.packageRel)) {
      continue;
    }
    if (globCharacters.test(f.packageRel)) {
      held.push(f.packageRel);
      continue;
    }
    targets.push(f.packageRel);
  }
  return [sortStrings(targets), sortStrings(held)];
}

// The helper's output.

/** CruiseViolation is one hit of a rule. */
export interface CruiseViolation {
  rule: string;
  from: string;
  to: string;
  specifier: string;
  cycle: string[];
}

/** CruiseUnresolved is an import the cruiser could not resolve. */
export interface CruiseUnresolved {
  from: string;
  module: string;
}

/** CruiseResult is what the helper prints. */
export interface CruiseResult {
  version: string;
  total_cruised: number;
  violations: CruiseViolation[];
  unresolved: CruiseUnresolved[];
  /**
   * edges maps each cruised file to the package's own files it imports, lazy
   * requires inside functions included.
   */
  edges: Map<string, string[]>;
  /**
   * unparsed are the TypeScript files, at most 500, that the parser could not
   * read to the end or that could not be read at all, and unparsed_total is
   * how many there are: what they import may be missing from the graph.
   */
  unparsed: string[];
  unparsed_total: number;
  error: string;
  /**
   * unreadable is "not_json" or "other_shape" when the run ended cleanly but
   * wrote a report that cannot be read, and raw is the start of that report.
   * Both are "" otherwise.
   */
  unreadable: string;
  raw: string;
}

const str: Schema = { kind: "string" };
const strings: Schema = { kind: "slice", type: "[]string", elem: str };
const violationType = "checks.cruiseViolation";
const unresolvedType = "checks.cruiseUnresolved";
const cruiseSchema: Schema = {
  kind: "struct",
  type: "checks.cruiseResult",
  fields: [
    { name: "version", schema: str },
    { name: "total_cruised", schema: { kind: "int" } },
    {
      name: "violations",
      schema: {
        kind: "slice",
        type: "[]" + violationType,
        elem: {
          kind: "struct",
          type: violationType,
          fields: [
            { name: "rule", schema: str },
            { name: "from", schema: str },
            { name: "to", schema: str },
            { name: "specifier", schema: str },
            { name: "cycle", schema: strings },
          ],
        },
      },
    },
    {
      name: "unresolved",
      schema: {
        kind: "slice",
        type: "[]" + unresolvedType,
        elem: {
          kind: "struct",
          type: unresolvedType,
          fields: [
            { name: "from", schema: str },
            { name: "module", schema: str },
          ],
        },
      },
    },
    {
      name: "edges",
      schema: { kind: "map", type: "map[string][]string", elem: strings },
    },
    { name: "unparsed", schema: strings },
    { name: "unparsed_total", schema: { kind: "int" } },
    { name: "error", schema: str },
    { name: "unreadable", schema: str },
    { name: "raw", schema: str },
  ],
};

/** cruiseOutputShape is the document js/depcruise.js documents. */
const cruiseOutputShape = shape.object(
  {
    version: shape.string,
    total_cruised: shape.number,
    violations: shape.array(
      shape.object(
        { rule: shape.string },
        {
          from: shape.string,
          to: shape.string,
          specifier: shape.string,
          cycle: shape.nullable(shape.array(shape.string)),
        },
      ),
    ),
    unresolved: shape.array(
      shape.object({}, { from: shape.string, module: shape.string }),
    ),
  },
  {
    edges: shape.mapOf(shape.nullable(shape.array(shape.string))),
    unparsed: shape.nullable(shape.array(shape.string)),
    unparsed_total: shape.number,
    error: shape.string,
    unreadable: shape.oneOf("not_json", "other_shape"),
    raw: shape.string,
  },
);

interface RawList<T> {
  items(): T[];
}

/**
 * parseCruiseResult decodes the helper's output as Go's json.Unmarshal does,
 * and throws where Go returned an error.
 */
export function parseCruiseResult(stdout: Uint8Array): CruiseResult {
  const raw = unmarshal(stdout, cruiseSchema) as {
    version: string;
    total_cruised: bigint;
    violations: RawList<
      Omit<CruiseViolation, "cycle"> & { cycle: RawList<string> | null }
    > | null;
    unresolved: RawList<CruiseUnresolved> | null;
    edges: Map<string, RawList<string> | null> | null;
    unparsed: RawList<string> | null;
    unparsed_total: bigint;
    error: string;
    unreadable: string;
    raw: string;
  };
  const edges = new Map<string, string[]>();
  for (const [k, v] of raw.edges ?? []) {
    edges.set(k, v?.items() ?? []);
  }
  return {
    version: raw.version,
    total_cruised: Number(raw.total_cruised),
    violations: (raw.violations?.items() ?? []).map((v) => ({
      ...v,
      cycle: v.cycle?.items() ?? [],
    })),
    unresolved: raw.unresolved?.items() ?? [],
    edges,
    unparsed: raw.unparsed?.items() ?? [],
    unparsed_total: Number(raw.unparsed_total),
    error: raw.error,
    unreadable: raw.unreadable,
    raw: raw.raw,
  };
}

async function runCycles(signal: AbortSignal, input: Input): Promise<Result> {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("modules.cycles runs in a package Context");
  }
  const u = installUnsupported(input.project, input.context);
  if (u !== null) {
    return unsupportedResult(u);
  }
  if (input.toolsetVolume === "") {
    return toolsetUnavailable(input, "dependency-cruiser");
  }
  const docker = input.docker;
  if (docker === null) {
    // Go dereferenced the nil driver here and panicked.
    throw new Error("no Docker driver is configured");
  }
  const [targets, held] = cruiseTargets(input.context);
  const q = (s: string): string => quoteJSONString(s, true);
  const helperIn = Buffer.from(
    `{"depcruise":${q(ToolBin + "/dependency-cruiser/bin/dependency-cruiser.mjs")},"config":${q("/jspf/depcruise.json")},"root":${q(workPath(pkg))},"files":[${targets.map(q).join(",")}]}`,
  );

  const res: Result = {
    status: StatusCompleted,
    command: ["node", "/jspf/depcruise.js", "/jspf/input.json"],
  };
  let c: ContainerResult;
  try {
    c = await docker.runContainer(
      signal,
      workingCopyToolContainer(
        input,
        "cruise",
        res.command ?? [],
        { path: "/jspf/depcruise.js", mode: 0o644, content: cruiseScript },
        fileListHelper,
        { path: "/jspf/depcruise.json", mode: 0o644, content: cruiseRules },
        { path: "/jspf/input.json", mode: 0o644, content: helperIn },
      ),
    );
  } catch (err) {
    return failedToRun(res, err);
  }
  toolRun(res, "dependency-cruiser");
  if (res.tool !== undefined && res.tool !== null) {
    res.tool.exit_code = c.exitCode;
  }
  if (c.exitCode !== 0) {
    return helperFailed(res, "dependency-cruiser", c, 800, input.redactor);
  }
  const tooLarge = tooLargeResult(
    res,
    cyclesID,
    input.context.id,
    "dependency-cruiser",
    "cruise",
    c,
  );
  if (tooLarge !== undefined) {
    return tooLarge;
  }
  // A helper that exits cleanly but prints something else than its document
  // says nothing about the package: a tool problem, with the raw output kept.
  let out: CruiseResult;
  try {
    requireShape("the cruise helper", c.stdout, cruiseOutputShape);
    out = parseCruiseResult(c.stdout);
  } catch (err) {
    return unreadableResult(
      res,
      cyclesID,
      input.context.id,
      "dependency-cruiser",
      "cruise",
      c,
      err instanceof UnreadableOutput
        ? err.summary
        : "it is not the document the helper writes",
    );
  }
  if (out.unreadable !== "") {
    // The helper ran, but the report of dependency-cruiser is no report: the
    // tool's answer says nothing about the package.
    return rawReportResult(res, input.context.id, out);
  }
  const r = interpretCycles(
    input,
    out,
    held,
    await cyclesEntryPoints(signal, input, targets),
  );
  r.command = res.command ?? [];
  return r;
}

/**
 * rawReportResult is the Result of a cruise whose report cannot be read: the
 * status tool_error with the reason code tool_output_unreadable and the raw
 * report kept as `cruise.report.json`.
 */
function rawReportResult(
  res: Result,
  contextID: string,
  out: CruiseResult,
): Result {
  const outputs = new ToolOutputs(cyclesID, contextID);
  outputs.rejectFiles(
    "dependency-cruiser",
    "cruise",
    [{ name: "report.json", content: Buffer.from(out.raw, "utf8") }],
    out.unreadable === "not_json"
      ? "its report is not valid JSON"
      : "its report does not have the shape dependency-cruiser documents",
  );
  const result: Result = { ...res, status: StatusCompleted };
  outputs.apply(result);
  return result;
}

/** ProductionEntries are the production entry points of a package. */
export interface ProductionEntries {
  /**
   * files are the package-relative entry points, the ones package.json names
   * first, then the ones the deployment files start.
   */
  files: string[];
  /** started holds the entry points that only a deployment file names. */
  started: Map<string, StartedEntry>;
  /**
   * unresolved are the start commands (the start script, the deployment
   * files) that did not resolve to a file of the project, in that order.
   */
  unresolved: UnresolvedStart[];
}

/**
 * cyclesEntryPoints returns the production entry points of the package among
 * the cruised files: the ones package.json names and the ones the project's
 * deployment files start. files is empty when there are none.
 */
export async function cyclesEntryPoints(
  signal: AbortSignal,
  input: Input,
  targets: readonly string[],
): Promise<ProductionEntries> {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("modules.cycles runs in a package Context");
  }
  const read = readManifest(input.snapshotDir, pkg.path);
  if (read.kind !== "ok") {
    return { files: [], started: new Map(), unresolved: [] };
  }
  const manifest = read.data;
  const cruised = new Set(targets);
  const exists = (p: string): boolean =>
    regularSize(input.snapshotDir, osJoin(pkg.path, p)) !== undefined;
  const entries: ProductionEntries = {
    files: productionEntryPoints(manifest, cruised, exists),
    started: new Map(),
    unresolved: [],
  };
  const known = new Set(entries.files);
  const processFile = processFileReader(input.snapshotDir, pkg.path);
  const script = startScriptEntryPoints(
    manifest,
    input.manifestPath(),
    cruised,
    processFile,
  );
  for (const f of script.files) {
    if (!known.has(f)) {
      known.add(f);
      entries.files.push(f);
    }
  }
  entries.unresolved = script.unresolved;
  const deployed = deploymentEntryPoints(
    await projectDeploymentCommands(signal, input),
    pkg.path,
    manifest,
    cruised,
    processFile,
  );
  for (const s of deployed.started) {
    if (!known.has(s.file)) {
      known.add(s.file);
      entries.files.push(s.file);
      entries.started.set(s.file, s);
    }
  }
  appendAll(entries.unresolved, deployed.unresolved);
  return entries;
}

/**
 * interpretCycles turns the helper's output into Findings. held lists the
 * files that were not given to the cruiser. Like the files ESLint cannot
 * parse, they are a Limitation and not a reason to call the Check partial: a
 * project with a `[id].js` file should not be incomplete for that.
 *
 * entries are the package's production entry points. A devDependency import
 * is reported only in a file they reach through the import edges, so a dev
 * script that only an npm script runs may use devDependencies; a Finding
 * names the deployment file that starts its entry point, when one does.
 * Without entry points every cruised file counts, and a Limitation says so;
 * the Check still completes, because it then reports more, not less. Cycles
 * are reported wherever they are.
 */
export function interpretCycles(
  input: Input,
  out: CruiseResult,
  held: readonly string[],
  entries: ProductionEntries,
): Result {
  const res: Result = { status: StatusCompleted };
  toolRun(res, "dependency-cruiser");
  if (out.error !== "") {
    res.status = StatusToolError;
    res.reasonCode = "dependency_cruiser_failed";
    res.reason = "dependency-cruiser failed: " + out.error;
    return res;
  }
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("modules.cycles runs in a package Context");
  }
  // Every Limitation is about this package, so each names its package.json.
  const manifest = input.manifestPath();
  const pkgPath = pkg.path;
  const limitation = (reasonCode: ReasonCode, message: string): Limitation =>
    newLimitation({
      reason_code: reasonCode,
      check_id: cyclesID,
      path: manifest,
      message,
    });
  let reached: Map<string, string> | null = null;
  if (entries.files.length > 0) {
    reached = reachedFrom(entries.files, out.edges);
  }

  // Test code is cruised for its imports, but a test may use devDependencies.
  const testFiles = new Set<string>();
  for (const f of pkg.files) {
    if (f.class === TestCode) {
      testFiles.add(f.packageRel);
    }
  }

  const seen = new Set<string>();
  let findings: Finding[] = [];
  for (const v of out.violations) {
    let f: Finding | null = null;
    switch (v.rule) {
      case "no-circular":
        f = cycleFinding(input, pkgPath, v, seen);
        break;
      case "not-to-dev-dep": {
        if (testFiles.has(v.from)) {
          continue;
        }
        const entry = reached?.get(v.from);
        if (reached !== null && entry === undefined) {
          continue;
        }
        f = devDependencyFinding(
          input,
          pkgPath,
          v,
          inProject(pkgPath, entry ?? ""),
          entries.started.get(entry ?? ""),
          seen,
        );
        break;
      }
    }
    if (f !== null) {
      findings.push(f);
    }
  }
  findings.sort((a, b) => {
    const pa = a.locations[0]?.path ?? "";
    const pb = b.locations[0]?.path ?? "";
    return (
      compareBytes(pa, pb) ||
      compareBytes(a.fingerprint.value, b.fingerprint.value)
    );
  });

  res.status = StatusCompleted;
  const limitations: Limitation[] = [];
  const cut = cutFindings(findings, {
    checkID: cyclesID,
    what: "Findings of dependency-cruiser",
    path: manifest,
  });
  findings = cut.kept;
  if (cut.limitation !== null) {
    limitations.push(cut.limitation);
    partialForCapped(
      res,
      "dependency-cruiser found more than the Report keeps",
    );
  }
  if (out.unresolved.length > 0) {
    const specs = sortStrings(out.unresolved.map((u) => u.module));
    limitations.push(
      limitation(
        "imports_not_resolved",
        "dependency-cruiser could not resolve these imports, which may be path aliases that only a bundler or compiler configuration knows, so a cycle through them is not seen: " +
          cutList(specs.map(shownSpecifier), 20).join(", "),
      ),
    );
  }
  if (entries.files.length === 0 || entries.unresolved.length > 0) {
    limitations.push(
      limitation(
        "production_entry_points_unknown",
        entryPointsUnknownMessage(input, entries),
      ),
    );
  }
  if (held.length > 0) {
    limitations.push(
      limitation(
        "files_not_scanned",
        "These files have glob characters in their names, which dependency-cruiser would read as patterns, and were not scanned: " +
          cutList(held.map(shownGlobbedPath), 20).join(", "),
      ),
    );
  }
  if (out.unparsed_total > 0) {
    const names = out.unparsed.map((p) => shownPath(inProject(pkgPath, p)));
    const shown = names.slice(0, maxUnparsedShown);
    const more = out.unparsed_total - shown.length;
    limitations.push(
      limitation(
        "files_not_parsed",
        "dependency-cruiser could not read these TypeScript files to the end, so what they import may be missing from the module graph and a cycle through them is not seen: " +
          shown.join(", ") +
          (more > 0 ? `, and ${String(more)} more` : ""),
      ),
    );
    // A file nobody read is not a measurement: the Check is partial, and the
    // Findings of the files that were read stay. A findings cut says so first.
    if (cut.limitation === null) {
      res.status = StatusPartial;
      res.reasonCode = "files_not_parsed";
      res.reason = `${String(out.unparsed_total)} TypeScript file${out.unparsed_total === 1 ? "" : "s"} could not be parsed, so what ${out.unparsed_total === 1 ? "it holds was" : "they hold were"} not checked; see the Limitation files_not_parsed`;
    }
  }
  res.findings = findings;
  if (limitations.length > 0) {
    res.limitations = limitations;
  }
  return res;
}

/** maxUnparsedShown is how many TypeScript files that could not be parsed the Limitation names. */
export const maxUnparsedShown = 20;

/** maxUnresolvedStarts is how many start commands that did not resolve the Limitation lists. */
export const maxUnresolvedStarts = 10;

/** maxStartCommandBytes is how many bytes of a start command the Limitation shows. */
export const maxStartCommandBytes = 200;

/**
 * entryPointsUnknownMessage is the message of production_entry_points_unknown.
 * Without an entry point it says that every Source code file counts as
 * production code and what the Check looked for. With start commands that did
 * not resolve it lists up to maxUnresolvedStarts of them, each with its file
 * and line; a command is project text and goes through the quoted-title
 * helper of the Redactor, one line, cut at maxStartCommandBytes.
 */
function entryPointsUnknownMessage(
  input: Input,
  entries: ProductionEntries,
): string {
  let message = "";
  if (entries.files.length === 0) {
    message =
      "No production entry point of this package was found among the cruised files, so every Source code file counts as production code for devDependency imports. Looked for: " +
      entryPointsLookedFor +
      ".";
  }
  const listed = entries.unresolved.slice(0, maxUnresolvedStarts);
  if (listed.length > 0) {
    const commands = listed.map(
      (u) =>
        `${redactedQuotedTitle(input.redactor, u.command, maxStartCommandBytes)} (${shownPath(u.source)}:${String(u.line)})`,
    );
    const more = entries.unresolved.length - listed.length;
    message +=
      (message === "" ? "" : " ") +
      "These start commands did not resolve to a file of the project, so what only they start is not a production entry point: " +
      commands.join(", ") +
      (more > 0 ? `, and ${String(more)} more` : "") +
      ".";
  }
  return message;
}

/**
 * inProject turns a path relative to the package into one relative to the
 * project, or "" when it leaves the project.
 */
export function inProject(pkgPath: string, rel: string): string {
  const p = join(pkgPath, rel);
  if (p === ".." || p.startsWith("../") || p.startsWith("/")) {
    return "";
  }
  return p;
}

/**
 * cycleFinding builds the Finding of a cycle, or null for one already
 * reported. dependency-cruiser reports a cycle from each of its edges, so the
 * members are sorted to give every view of the cycle one Finding and one
 * fingerprint. A cycle of one member, a module that imports itself, is one
 * Finding with one location.
 */
function cycleFinding(
  input: Input,
  pkgPath: string,
  v: CruiseViolation,
  seen: Set<string>,
): Finding | null {
  const ring = v.cycle.length === 0 ? [v.from, v.to] : v.cycle;
  // The ring closes on the file it started from; keep each member once.
  const members = new Set(ring);
  members.add(v.from);
  const sorted: string[] = [];
  for (const m of members) {
    const p = inProject(pkgPath, m);
    if (p === "") {
      return null;
    }
    sorted.push(p);
  }
  sortStrings(sorted);
  const key = sorted.join("\x00");
  if (seen.has(key)) {
    return null;
  }
  seen.add(key);

  const rule = ruleCircularImport;
  const first = sorted[0] ?? "";
  if (sorted.length === 1) {
    // A cycle of one member: the module imports itself, `require('./service')`
    // inside service.js, or its own folder through the index.
    return newFinding({
      check_id: cyclesID,
      context_id: input.context.id,
      rule_id: rule,
      fingerprint: newFingerprint(cyclesID, rule, first, first),
      kind: KindDefect,
      severity: SeverityWarning,
      confidence: ConfidenceConfirmed,
      title: "A module imports itself",
      message: "The module imports itself.",
      locations: [input.location("primary", first, 0, 0)],
      evidence: [
        untrusted("tool_output", `${first} -> ${first}`, "dependency-cruiser"),
      ],
      reproduction: input.reproduction(cyclesID),
      limitations: [],
    });
  }

  // Show the ring from its smallest member, in the order of the imports.
  let shown = ring.map((m) => inProject(pkgPath, m));
  if (shown[0] !== shown[shown.length - 1]) {
    shown.push(shown[0] ?? "");
  }
  shown = shown.slice(0, -1);
  let start = 0;
  shown.forEach((m, i) => {
    if (compareBytes(m, shown[start] ?? "") < 0) {
      start = i;
    }
  });
  shown = [...shown.slice(start), ...shown.slice(0, start)];
  shown.push(shown[0] ?? "");

  const all = [
    input.location("primary", first, 0, 0),
    ...sorted.slice(1).map((p) => input.location("related", p, 0, 0)),
  ];
  const { kept: locations, note } = cutLocations(all);
  const chain = shown.join(" -> ");
  return newFinding({
    check_id: cyclesID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(cyclesID, rule, first, sorted.join(" ")),
    kind: KindDefect,
    severity: SeverityWarning,
    confidence: ConfidenceConfirmed,
    title: "Modules import each other in a cycle",
    message: ringMessage(shown.map(shownPath), note),
    locations,
    evidence: [untrusted("tool_output", chain, "dependency-cruiser")],
    reproduction: input.reproduction(cyclesID),
    limitations: [],
  });
}

/**
 * ringMessage is the message of a cycle: the shown members in the order of the
 * imports. A ring that does not fit in a trusted field is shown up to the last
 * member that fits, and the message says that it was cut; note says how many
 * locations the Finding left out.
 */
function ringMessage(shown: readonly string[], note: string): string {
  const full = "Circular import: " + shown.join(" -> ") + ".";
  const tail = note === "" ? "" : " " + note;
  if (
    Buffer.byteLength(full) + Buffer.byteLength(tail) <=
    MaxTrustedTextBytes
  ) {
    return full + tail;
  }
  const cutNote = " ... (the chain is cut here)." + tail;
  const prefix = "Circular import: ";
  const room =
    MaxTrustedTextBytes -
    Buffer.byteLength(prefix) -
    Buffer.byteLength(cutNote);
  return prefix + joinUpToSize(shown, " -> ", room) + cutNote;
}

/**
 * devDependencyFinding builds the Finding of production code that imports a
 * package that is only a devDependency. entry is the project-relative entry
 * point that reaches the file, or "" when the entry points are unknown, and
 * startedBy says which deployment file starts it, when one does. The
 * fingerprint leaves both out, so a Finding keeps its identity either way.
 */
function devDependencyFinding(
  input: Input,
  pkgPath: string,
  v: CruiseViolation,
  entry: string,
  startedBy: StartedEntry | undefined,
  seen: Set<string>,
): Finding | null {
  const from = inProject(pkgPath, v.from);
  const spec = v.specifier;
  if (from === "" || spec === "") {
    return null;
  }
  const key = "dev\x00" + from + "\x00" + spec;
  if (seen.has(key)) {
    return null;
  }
  seen.add(key);

  const rule = "dev-dependency-in-production";
  let runBy = "";
  if (startedBy !== undefined && startedBy.deploymentFile !== "") {
    runBy = ` (run by \`${shownPath(startedBy.deploymentFile)}\` through \`${shownCommand(startedBy.command)}\`)`;
  }
  let subject = shownPath(from);
  if (entry === "") {
    // The entry points are unknown.
  } else if (entry === from) {
    subject = `${shownPath(from)}, a production entry point${runBy},`;
  } else {
    subject = `${shownPath(from)}, reached from the production entry point \`${shownPath(entry)}\`${runBy},`;
  }
  const msg = `${subject} imports \`${shownSpecifier(spec)}\`, which package.json lists only under devDependencies, so it is missing wherever only production dependencies are installed.`;
  return newFinding({
    check_id: cyclesID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(cyclesID, rule, from, spec),
    kind: KindDefect,
    severity: SeverityWarning,
    confidence: ConfidenceLikely,
    title: "Production code imports a devDependency",
    message: msg,
    locations: [input.location("primary", from, 0, 0)],
    evidence: [untrusted("tool_output", spec, "dependency-cruiser")],
    reproduction: input.reproduction(cyclesID),
    limitations: [],
  });
}
