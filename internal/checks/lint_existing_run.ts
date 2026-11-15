// lint.existing's runs of the project's own linters (Go: lint_existing_run.go).
// The two linters, as the Check starts them. The arguments are constants: the
// only path they hold is ".", so nothing the project names can be read as an
// option or a glob. Both run from the package's own node_modules, so the
// version is the one the lockfile locked.
import { maxCapture } from "../docker/common.ts";
import type { ContainerResult } from "../docker/driver.ts";
import { withTimeout } from "../gocompat/context.ts";
import { millisecond } from "../gocompat/time.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { join } from "../gocompat/path.ts";
import { marshalAny } from "../gocompat/marshal_any.ts";
import { toLower, trimSpace } from "../gocompat/strings.ts";
import { goString, trimSpaceBytes } from "../gocompat/utf8.ts";
import {
  type Artifact,
  type Finding,
  type Limitation,
  SeverityError,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
  StatusUnsupported,
} from "../resultset/types.ts";
import { newArtifact, newLimitation } from "../resultset/zero.ts";
import { quote } from "../resultset/quote.ts";
import { eslintMaxFindings } from "./lint_correctness.ts";
import { installUnsupported } from "./unsupported.ts";
import {
  redactedErrorText,
  redactedOneLineTail,
  redactedTitle,
  redactedShorten,
} from "./cut_redacted.ts";
import { classifyESLintExit2, messageLines } from "./eslint_exit_two.ts";
import { failedToRun } from "./helper_result.ts";
import type { Input, Result } from "./input.ts";
import {
  biomeConfigDiagnostic,
  biomeConfigFile,
  type BiomeReport,
  biomeReport,
  eslintCrashWarning,
  eslintCrashWords,
  lintExistingID,
  lintProjectError,
  projectESLintFindings,
  projectFile,
} from "./lint_existing_parse.ts";
import {
  type BiomeUnsupported,
  biomeUnsupported,
  lockedBiomeVersion,
} from "./biome_version.ts";
import { loadPackage } from "./lockfile_support.ts";
import { type Linters, lintersOf, runsESLint } from "./lint_existing.ts";
import { commandLogArtifact, workMount, workPath } from "./package_install.ts";
import { shownPath, shownWord } from "./shown_text.ts";
import {
  type LegacyModeWalk,
  legacyModeRequested,
  legacyModeSetting,
  legacyModeVariable,
} from "./eslint_legacy_mode.ts";
import { readScripts } from "../discovery/testfiles.ts";
import {
  rawOutputArtifacts,
  ToolOutputs,
  UnreadableOutput,
  type RawFile,
} from "./tool_output.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import { appendAll } from "../gocompat/append.ts";

interface LintTool {
  name: string;
  /** module is the npm package that holds the linter. */
  module: string;
  bin: string;
  args: string[];
}

/**
 * lintOutMount is the folder of the container that the tool owns: a volume of
 * its own, mounted for writing next to the Working copy, which is read-only.
 * ESLint writes its JSON result to eslintResultFile there, so that what the
 * project's configuration prints on stdout cannot mix with the result, and
 * the project's code has no path to it through the Working copy.
 */
export const lintOutMount = "/jspf-lint";
export const eslintResultFile = lintOutMount + "/eslint.json";

const eslintTool: LintTool = {
  name: "eslint",
  module: "eslint",
  bin: "node_modules/eslint/bin/eslint.js",
  args: [
    "--format",
    "json",
    "--output-file",
    eslintResultFile,
    // A pattern that matches no file is no error of ESLint: "no file to lint"
    // is the Limitation lint_no_files, not exit code 2.
    "--no-error-on-unmatched-pattern",
    ".",
  ],
};
const biomeTool: LintTool = {
  name: "biome",
  module: "@biomejs/biome",
  bin: "node_modules/@biomejs/biome/bin/biome",
  args: ["lint", "--reporter=json", "."],
};

/**
 * biomeNoVCS is the flag of the one retry, for a project whose VCS
 * integration cannot work without the .git folder that a Snapshot never has.
 */
const biomeNoVCS = "--vcs-enabled=false";

const command = (t: LintTool): string[] => ["node", t.bin, ...t.args];

/** versionQuery reads the installed version from the linter's own package.json. */
const versionQuery = (t: LintTool): string[] => [
  "node",
  "-p",
  `require('./node_modules/${t.module}/package.json').version`,
];

/**
 * ResultFile is what a linter wrote to its result file: the bytes, and
 * whether they are the start of a longer file that was cut at the limit of
 * what a container's output may hold.
 */
export interface ResultFile {
  readonly bytes: Buffer;
  readonly cut: boolean;
}

/**
 * LintRun is a finished lint container. resultFile is what it left in the
 * tool's folder: null when no file was there or it could not be copied out.
 */
export interface LintRun extends ContainerResult {
  readonly resultFile?: ResultFile | null;
}

/**
 * LintContainer runs one command of the Check in the package's folder of the
 * Working copy. resultFile is the path of the file the command writes its
 * result to, or null for a command that prints it; the container then has the
 * tool's folder mounted and the run carries the file's content. env is added
 * to the container's environment.
 */
export type LintContainer = (
  signal: AbortSignal,
  input: Input,
  name: string,
  cmd: string[],
  resultFile?: string | null,
  env?: Readonly<Record<string, string>>,
) => Promise<LintRun>;

/**
 * The linters read the project's configuration, which is JavaScript, so the
 * container is as closed as one that runs tests: the Run's internal network,
 * the Working copy mounted read-only and no environment from the host.
 */
const defaultRunLintContainer: LintContainer = async (
  signal,
  input,
  name,
  cmd,
  resultFile = null,
  extraEnv = {},
) => {
  const pkg = input.context.package;
  const docker = input.docker;
  const node = input.context.node;
  if (pkg === null || docker === null || node === null) {
    // Go dereferenced the nil driver or Node runtime here and panicked.
    throw new Error("no Docker driver or Node image is configured");
  }
  const suffix = name + "-" + toLower(input.context.id);
  const mounts = [
    { volume: input.workVolume, path: workMount, readOnly: true },
  ];
  let out = "";
  if (resultFile !== null) {
    out = await docker.createVolume(signal, "out-" + suffix);
    mounts.push({ volume: out, path: lintOutMount, readOnly: false });
  }
  const c = await docker.runContainer(signal, {
    name: suffix,
    image: node.image,
    cmd,
    env: { NO_COLOR: "1", FORCE_COLOR: "0", CI: "true", ...extraEnv },
    workDir: workPath(pkg),
    network: input.network,
    mounts,
  });
  // A run that ended with a code above 2 wrote no result; nothing is copied.
  // Exit code 2 is the exit of a crash, which ESLint may have left a result
  // for: the copy finds no file when it did not.
  if (resultFile === null || c.oomKilled || c.exitCode > 2) {
    return c;
  }
  return {
    ...c,
    resultFile: await readResultFile(
      signal,
      input,
      node.image,
      "lintresult-" + suffix,
      out,
      resultFile,
    ),
  };
};

/**
 * readResultFile copies the result file out of the tool's folder as a stream,
 * with a time limit of a minute. It is null when the file is not there or the
 * copy did not work. A file longer than a container's output may be is cut at
 * that limit and says so.
 */
async function readResultFile(
  signal: AbortSignal,
  input: Input,
  image: string,
  name: string,
  volume: string,
  path: string,
): Promise<ResultFile | null> {
  const docker = input.docker;
  if (docker === null) {
    return null;
  }
  const r = withTimeout(
    signal,
    BigInt(input.limits.readResultFileMs) * millisecond,
  );
  const chunks: Buffer[] = [];
  const got = { kept: 0, cut: false };
  try {
    const size = await docker.streamVolumeFile(
      r.signal,
      { name, image, volume, path },
      (bytes) => {
        const room = maxCapture - got.kept;
        if (bytes.length > room) {
          chunks.push(bytes.subarray(0, room));
          got.kept += room;
          got.cut = true;
          return false;
        }
        chunks.push(bytes);
        got.kept += bytes.length;
        return true;
      },
    );
    // A copy that ended early is no file: it is not read as a short one.
    if (size === null || (!got.cut && got.kept !== size)) {
      return null;
    }
  } catch {
    return null;
  } finally {
    r.cancel();
  }
  return { bytes: Buffer.concat(chunks), cut: got.cut };
}

let runLintContainer: LintContainer = defaultRunLintContainer;

/** useLintContainer replaces the container step and returns the restore function. */
export function useLintContainer(fn: LintContainer): () => void {
  const old = runLintContainer;
  runLintContainer = fn;
  return () => {
    runLintContainer = old;
  };
}

/** LintRecord is what one linter run leaves behind. */
interface LintRecord {
  name: string;
  version: string;
  command: string[];
  exit_code: number;
  /** override says what the adapter changed in the command, and why. */
  override: string;
}

/** LintOutcome is the result of running one linter. */
interface LintOutcome {
  record: LintRecord | null;
  findings: Finding[];
  limitations: Limitation[];
  /**
   * notPrinted is the count of diagnostics that the linter found and left out
   * of its report (Biome's summary.diagnosticsNotPrinted).
   */
  notPrinted: number;
  /**
   * failed is set when the linter could not run for a reason that is not the
   * project's: the Run's fault, or ours.
   */
  failed: Result | null;
  /**
   * partial is set when the linter ended early: what it found is kept, and the
   * Check is partial with this reason code and reason.
   */
  partial: { code: ReasonCode; reason: string } | null;
  /** artifacts are the logs of runs whose stdout holds more than the result. */
  artifacts: Artifact[];
  /**
   * crashed is set when the linter reported an internal error of its own: it
   * says nothing about the project, so it is no Finding. The Result is what
   * the Check ends with when nothing else could be read.
   */
  crashed: Result | null;
}

const outcome = (o: Partial<LintOutcome>): LintOutcome => ({
  record: null,
  findings: [],
  limitations: [],
  notPrinted: 0,
  failed: null,
  partial: null,
  artifacts: [],
  crashed: null,
  ...o,
});

export async function runLintExisting(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const pkg = input.pkg();
  const u = installUnsupported(input.project, input.context);
  if (u !== null) {
    return {
      status: StatusUnsupported,
      reasonCode: u.code,
      reason: u.reason,
    };
  }
  const l = lintersOf(input.snapshotDir, pkg);

  // A linter whose output cannot be read is a tool problem, not a finding
  // about the project: outputs collects those calls and turns them into the
  // status of the execution at the end.
  const outputs = new ToolOutputs(lintExistingID, input.context.id);
  const outcomes: LintOutcome[] = [];
  if (runsESLint(l)) {
    outcomes.push(await runESLint(signal, input, l, outputs));
  }
  if (l.biome) {
    outcomes.push(await runBiome(signal, input, outputs));
  }

  const limitations: Limitation[] = [];
  const res: Result = {
    status: StatusCompleted,
    findings: [],
    limitations,
  };
  let failed: Result | null = null;
  let crashed: Result | null = null;
  let answered = 0;
  let notPrinted = 0;
  const records: LintRecord[] = [];
  const commands: string[][] = [];
  for (const o of outcomes) {
    res.findings = [...(res.findings ?? []), ...o.findings];
    appendAll(limitations, o.limitations);
    notPrinted += o.notPrinted;
    if (o.crashed !== null) {
      crashed ??= o.crashed;
      // A linter that crashed has answered only when it printed diagnostics
      // besides the internal error.
      if (o.findings.length > 0) {
        answered++;
      }
    } else if (o.failed === null) {
      answered++;
    } else {
      failed ??= o.failed;
    }
    if (o.record !== null) {
      records.push(o.record);
      commands.push(o.record.command);
      res.tool ??= {
        name: o.record.name,
        version: o.record.version,
        exit_code: o.record.exit_code,
      };
    }
  }
  res.command = joinCommands(commands);

  if (records.length > 0) {
    const doc = marshalAny(
      {
        check: lintExistingID,
        context_id: input.context.id,
        linters: records.map((r) => ({
          name: r.name,
          version: r.version,
          command: r.command,
          exit_code: r.exit_code,
          ...(r.override === "" ? {} : { override: r.override }),
        })),
      },
      { indent: "  " },
    );
    res.artifacts = [
      newArtifact({
        id: "linters-" + input.context.id,
        path: join(
          "artifacts",
          lintExistingID,
          input.context.id,
          "linters.json",
        ),
        media_type: "application/json",
        content: Buffer.from(doc + "\n"),
      }),
    ];
    for (const o of outcomes) {
      appendAll(res.artifacts, o.artifacts);
    }
  }

  const [kept, cut] = capFindings(res.findings ?? [], eslintMaxFindings);
  res.findings = kept;
  if (cut > 0) {
    limitations.push(
      newLimitation({
        reason_code: "findings_cut",
        check_id: lintExistingID,
        message: `The Report keeps the first ${String(eslintMaxFindings)} diagnostics of the project's linters, every error first; ${String(cut)} more were found and are left out.`,
      }),
    );
    res.status = StatusPartial;
    res.reasonCode = "check_could_not_run_on_some_files";
    res.reason =
      "some diagnostics are missing from this Check; see the Limitations";
  }

  if (notPrinted > 0) {
    // A list that Biome cut is never complete: the diagnostics it left out may
    // hold an error. Biome's count is what the Report says.
    limitations.push(
      newLimitation({
        reason_code: "findings_cut",
        check_id: lintExistingID,
        message: `Biome did not print ${String(notPrinted)} of the diagnostics it found, so the Report does not hold them.`,
      }),
    );
    res.status = StatusPartial;
    res.reasonCode = "findings_cut";
    res.reason = `Biome left ${String(notPrinted)} diagnostics out of its report; see the Limitations`;
  }

  for (const o of outcomes) {
    if (o.partial !== null && res.status === StatusCompleted) {
      res.status = StatusPartial;
      res.reasonCode = o.partial.code;
      res.reason = o.partial.reason;
    }
  }

  const problem = failed ?? crashed;
  if (problem !== null) {
    // Nothing could be said about any linter: the failure is the result.
    if (answered === 0) {
      problem.command = res.command;
      if (crashed !== null) {
        // Biome's raw output is the evidence of the crash.
        problem.artifacts = [
          ...(res.artifacts ?? []),
          ...(failed?.artifacts ?? []),
          ...(crashed.artifacts ?? []),
        ];
        if (failed === null && res.tool !== undefined) {
          problem.tool = res.tool;
        }
      }
      return problem;
    }
    res.status = StatusPartial;
    res.reasonCode =
      failed === null
        ? "linter_crashed"
        : failed.status === StatusUnsupported && crashed === null
          ? (failed.reasonCode ?? "linter_could_not_run")
          : "linter_could_not_run";
    res.reason = [failed, crashed]
      .flatMap((r) => (r?.reason === undefined ? [] : [r.reason]))
      .join(" ");
    res.artifacts = [
      ...(res.artifacts ?? []),
      ...(failed?.artifacts ?? []),
      ...(crashed?.artifacts ?? []),
    ];
  }
  outputs.apply(res);
  return res;
}

/**
 * joinCommands gives the commands of several linters as one argument array,
 * separated by "&&".
 */
export function joinCommands(commands: string[][]): string[] {
  const out: string[] = [];
  commands.forEach((c, i) => {
    if (i > 0) {
      out.push("&&");
    }
    appendAll(out, c);
  });
  return out;
}

/**
 * capFindings keeps at most max findings: every Gate first, then every other
 * error, then the rest. An error outside Source code is no Gate but still
 * counts in the Project linter part, so it must not be cut before a warning.
 * It returns how many it left out.
 */
export function capFindings(
  findings: Finding[],
  max: number,
): [Finding[], number] {
  if (findings.length <= max) {
    return [findings, 0];
  }
  const rank = (f: Finding): number =>
    f.gate ? 0 : f.severity === SeverityError ? 1 : 2;
  const ordered = findings.toSorted((a, b) => rank(a) - rank(b));
  return [ordered.slice(0, max), findings.length - max];
}

/**
 * installedVersion asks the Working copy for the version of a linter. It says
 * whether the linter is installed; a failure that is no sign of a missing
 * package is a failure of the Run.
 */
async function installedVersion(
  signal: AbortSignal,
  input: Input,
  t: LintTool,
): Promise<
  | { version: string; installed: true }
  | { installed: false; failed: Result | null }
> {
  let c: ContainerResult;
  try {
    c = await runLintContainer(
      signal,
      input,
      "lintversion-" + t.name,
      versionQuery(t),
    );
  } catch (err) {
    return {
      installed: false,
      failed: failedToRun({ status: StatusToolError }, err),
    };
  }
  if (c.oomKilled || c.exitCode > 1) {
    return {
      installed: false,
      failed: brokenRun(input, t.name, "the version query", c, null),
    };
  }
  const version = trimSpace(goString(c.stdout));
  if (c.exitCode !== 0 || version === "") {
    return { installed: false, failed: null };
  }
  return { version, installed: true };
}

/**
 * brokenRun is the Result of a linter run that failed for no reason in the
 * project's files.
 */
function brokenRun(
  input: Input,
  tool: string,
  what: string,
  c: ContainerResult,
  cmd: string[] | null,
): Result {
  let reason = `${tool}: ${what} exited with ${String(c.exitCode)}: ${redactedOneLineTail(input.redactor, goString(c.stderr), 800)}`;
  if (c.oomKilled) {
    reason = `${tool}: ${what} ran out of memory: ${redactedOneLineTail(input.redactor, goString(c.stderr), 800)}`;
  }
  const res: Result = {
    status: StatusToolError,
    reasonCode: "linter_failed",
    reason,
  };
  if (cmd !== null) {
    res.command = cmd;
  }
  return res;
}

/** notInstalled is the project error of a linter that its own dependencies do not provide. */
function notInstalled(input: Input, t: LintTool): Finding[] {
  return [
    lintProjectError(
      input,
      t.name,
      t.name + "-not-installed",
      `${t.name} is a dependency but not installed`,
      `The package lists ${t.module} as a dependency, but \`node_modules/${t.module}\` is not there after the install, so the project's own lint could not run in CI either.`,
      "",
      "package.json",
    ),
  ];
}

// --- ESLint ---

/** legacyModeOverride is what the lint record says about the variable the run sets. */
const legacyModeOverride = `${legacyModeSetting} was set in the container, because the package has a legacy ESLint config and no flat config, ESLint 9 reads it only with that setting, and a script of the package that runs eslint sets it`;

/**
 * asksForLegacyMode says whether the run sets ESLINT_USE_FLAT_CONFIG=false as
 * the project's own lint script does: ESLint is major 9, the package has a
 * legacy config and no flat config (l.legacyESLint is empty with a flat
 * config), and a script of the package that runs eslint sets the variable.
 * ESLint 10 has no legacy mode and ignores the variable, so with it the lint
 * cannot run and the Gate eslint-legacy-config stays; ESLint 8 reads a legacy
 * config without the variable.
 */
function asksForLegacyMode(
  input: Input,
  l: Linters,
  version: string,
): LegacyModeWalk | null {
  const pkg = input.context.package;
  if (pkg === null || l.legacyESLint === "" || version.split(".")[0] !== "9") {
    return null;
  }
  return legacyModeRequested(
    readScripts(input.snapshotDir, join(input.snapshotDir, pkg.path)),
  );
}

async function runESLint(
  signal: AbortSignal,
  input: Input,
  l: Linters,
  outputs: ToolOutputs,
): Promise<LintOutcome> {
  const t = eslintTool;
  const v = await installedVersion(signal, input, t);
  if (!v.installed) {
    if (v.failed !== null) {
      return outcome({ failed: v.failed });
    }
    outputs.answered(); // a linter that is missing is an answer
    return outcome({ findings: notInstalled(input, t) });
  }
  const version = v.version;
  const cmd = command(t);
  const walk = asksForLegacyMode(input, l, version);
  const legacyMode = walk?.requested === true;
  let c: LintRun;
  try {
    c = await runLintContainer(
      signal,
      input,
      "lint-eslint",
      cmd,
      eslintResultFile,
      legacyMode ? { [legacyModeVariable]: "false" } : {},
    );
  } catch (err) {
    return outcome({ failed: failedToRun({ status: StatusToolError }, err) });
  }
  const record: LintRecord = {
    name: t.name,
    version,
    command: cmd,
    exit_code: c.exitCode,
    override: legacyMode ? legacyModeOverride : "",
  };
  const out = outcome({ record });
  if (walk?.decided === false) {
    out.limitations.push(
      newLimitation({
        reason_code: "eslint_legacy_mode_not_decided",
        check_id: lintExistingID,
        message:
          "The lint scripts of this package are too large to read completely; whether they ask ESLint for its legacy mode is not decided.",
      }),
    );
  }

  if (!c.oomKilled && c.exitCode <= 1) {
    const found = readESLintResult(input, outputs, c);
    out.findings = found ?? [];
    if (found !== undefined && trimSpaceBytes(c.stdout).length > 0) {
      // What the project's configuration printed while ESLint loaded it.
      out.artifacts.push(
        commandLogArtifact(
          input.redactor,
          join("artifacts", lintExistingID, input.context.id, "eslint.log"),
          cmd,
          c,
        ),
      );
    }
    return out;
  }
  if (!c.oomKilled && c.exitCode === 2) {
    // ESLint's exit code for a configuration or internal error.
    return eslintExitedWithTwo(input, l, outputs, out, c, version);
  }
  out.failed = brokenRun(input, t.name, "the lint run", c, cmd);
  return out;
}

/** maxQuotedLineBytes is the most of one line of ESLint's text that a trusted field quotes. */
const maxQuotedLineBytes = 200;

/**
 * quotedFirstLine is ": " and the first line of ESLint's message (the first
 * line that says something when stderr has no banner), redacted, on one line
 * and cut; "" when stderr says nothing.
 */
function quotedFirstLine(input: Input, stderr: string): string {
  const line =
    messageLines(stderr)[0] ??
    stderr
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ??
    "";
  return line === ""
    ? ""
    : `: ${redactedErrorText(input.redactor, line, maxQuotedLineBytes)}`;
}

/**
 * noFlatConfigFound says whether stderr is ESLint's message for the one case
 * the Gate eslint-legacy-config is made for: ESLint 9 or newer found no flat
 * config ("ESLint couldn't find an eslint.config.(js|mjs|cjs) file."). A
 * flat config that fails to load names its file too, so that word alone does
 * not tell the two apart.
 */
function noFlatConfigFound(stderr: string): boolean {
  return messageLines(stderr).some((line) =>
    line.startsWith("ESLint couldn't find an eslint.config"),
  );
}

/**
 * eslintExitedWithTwo is the outcome of an ESLint run that ended with exit
 * code 2. A legacy configuration that ESLint no longer reads and a
 * configuration it cannot load are defects of the project: the Gates below are
 * ESLint's own answer, so the call counts as answered. No file to lint is no
 * defect, a crash of a rule or parser is a warning, and a text that no message
 * of the list matches (eslint_exit_two.ts) is a problem of the tool.
 */
function eslintExitedWithTwo(
  input: Input,
  l: Linters,
  outputs: ToolOutputs,
  out: LintOutcome,
  c: LintRun,
  version: string,
): LintOutcome {
  const t = eslintTool;
  const stderr = goString(c.stderr);
  if (l.legacyESLint !== "" && noFlatConfigFound(stderr)) {
    outputs.answered();
    out.findings = [
      lintProjectError(
        input,
        t.name,
        "eslint-legacy-config",
        "The ESLint configuration is in a format the installed ESLint no longer reads",
        `The package has the legacy ESLint configuration ${shownPath(projectFile(input, l.legacyESLint))} and ESLint ${shownWord(version, "version")} installed. ESLint reads only an eslint.config.* file since version 9 (the legacy format needs ESLINT_USE_FLAT_CONFIG=false up to version 9 and is gone in version 10), so the project's own lint fails: no eslint.config.* file was found.`,
        stderr,
        l.legacyESLint,
      ),
    ];
    return out;
  }
  const cause = classifyESLintExit2(stderr);
  switch (cause.cause) {
    case "config":
      outputs.answered();
      out.findings = [
        lintProjectError(
          input,
          t.name,
          "eslint-failed",
          "ESLint failed with the project's configuration",
          `ESLint ${shownWord(version, "version")} exited with 2, its code for a configuration or internal error: ${redactedErrorText(input.redactor, cause.line, maxQuotedLineBytes)}`,
          stderr,
          "package.json",
        ),
      ];
      return out;
    case "no_files":
      outputs.answered();
      out.limitations.push(
        newLimitation({
          reason_code: "lint_no_files",
          check_id: lintExistingID,
          message: `ESLint found no file to lint in ${shownPath(input.pkg().path)} with the project's configuration.`,
        }),
      );
      return out;
    case "crashed": {
      outputs.answered();
      // ESLint writes no result when it crashes; what a file holds is kept.
      const found =
        c.resultFile == null ? undefined : readESLintResult(input, outputs, c);
      const words = eslintCrashWords(input, cause.rule, cause.file);
      out.findings = [
        ...(found ?? []),
        eslintCrashWarning(
          input,
          cause.rule,
          cause.file,
          stderr,
          found !== undefined,
        ),
      ];
      out.partial = {
        code: "linter_crashed",
        reason: `ESLint ended with exit code 2 after ${words.rule} of the project's configuration threw an error while ESLint linted ${words.file}; see the warning eslint-rule-crashed.`,
      };
      return out;
    }
    case "unrecognized": {
      // Neither a message ESLint prints for a configuration it cannot load nor
      // anything else this tool knows: the project is not blamed, and the
      // output stays for a reader.
      // The reason has fixed words and one capped line of the text; the whole
      // output is in the artifacts.
      const failed: Result = {
        status: StatusToolError,
        reasonCode: "lint_failed_unrecognized",
        reason: `${t.name}: the lint run exited with 2${quotedFirstLine(input, stderr)} (the tool does not know this message, so it does not blame the project; ESLint's raw output is in "artifacts/${lintExistingID}/${input.context.id}/lint-eslint.stdout.txt" and "lint-eslint.stderr.txt")`,
      };
      if (out.record?.command != null) {
        failed.command = out.record.command;
      }
      failed.artifacts = rawOutputArtifacts(
        lintExistingID,
        input.context.id,
        "lint-eslint",
        c,
      );
      out.failed = failed;
      return out;
    }
  }
}

/**
 * readESLintResult reads the result file of a run that ended with 0 or 1. It
 * records a result that cannot be read in outputs, with the raw streams of
 * the run and the file, and returns undefined then. A file that is not there
 * is as unreadable as one that is no JSON list: ESLint writes it for every
 * run that ends with 0 or 1.
 */
function readESLintResult(
  input: Input,
  outputs: ToolOutputs,
  c: LintRun,
): Finding[] | undefined {
  const file = c.resultFile ?? null;
  if (file === null) {
    outputs.reject("eslint", "lint-eslint", c, "ESLint left no result file");
    return undefined;
  }
  if (file.cut) {
    // The start of the file is what the raw output of the call keeps.
    outputs.rejectTooLarge("eslint", "lint-eslint", {
      stdout: file.bytes,
      stderr: c.stderr,
      stdoutTruncated: true,
    });
    return undefined;
  }
  try {
    const found = projectESLintFindings(input, file.bytes);
    outputs.answered();
    return found;
  } catch (err) {
    if (!(err instanceof UnreadableOutput)) {
      // A defect of the reader: the execution ends internal_error.
      throw err;
    }
    const raw: RawFile[] =
      file.bytes.length > 0
        ? [{ name: "result.json", content: file.bytes }]
        : [];
    outputs.reject("eslint", "lint-eslint", c, err.summary, "", raw);
    return undefined;
  }
}

/** firstLine is the first line of the text that says something. */
function firstLine(input: Input, s: string): string {
  for (const raw of s.split("\n")) {
    const line = trimSpace(raw);
    if (line !== "" && !line.startsWith("Oops!")) {
      return redactedTitle(input.redactor, line);
    }
  }
  return "no message";
}

// --- Biome ---

/**
 * readBiomeReport reads what a run of Biome printed on stdout. It never
 * throws: output that is no report comes back as the UnreadableOutput that
 * says why, for the caller to decide what it means.
 */
function readBiomeReport(
  input: Input,
  c: ContainerResult,
): BiomeReport | UnreadableOutput {
  try {
    return biomeReport(input, c.stdout);
  } catch (err) {
    return err instanceof UnreadableOutput
      ? err
      : new UnreadableOutput(
          errorMessage(err),
          "it is not the report Biome documents",
          { cause: err },
        );
  }
}

/** printedNoReport says that a run left stdout empty: Biome never got as far as linting. */
const printedNoReport = (c: ContainerResult): boolean =>
  trimSpaceBytes(c.stdout).length === 0;

/**
 * vcsProblem recognises the Biome errors that the missing .git folder causes:
 * a VCS integration that looks for an ignore file or a client folder.
 */
function vcsProblem(stderr: string): boolean {
  const s = toLower(stderr);
  return ["ignore file", "vcs", "version control"].some((hint) =>
    s.includes(hint),
  );
}

/**
 * runBiome runs Biome and reads its JSON report. What it says about the
 * project is only what Biome says in its own words: its diagnostics, and its
 * own diagnostic that the configuration is wrong when it prints no report. A
 * run whose output cannot be read is recorded in outputs as a tool problem.
 */
async function runBiome(
  signal: AbortSignal,
  input: Input,
  outputs: ToolOutputs,
): Promise<LintOutcome> {
  const t = biomeTool;
  // The lockfile says it without a container; the installed version is the
  // same one, and decides when no lockfile could be read.
  const locked = biomeUnsupported(lockedBiomeVersion(loadPackage(input).lock));
  if (locked !== null) {
    return outcome({ failed: unsupportedBiome(locked) });
  }
  const v = await installedVersion(signal, input, t);
  if (!v.installed) {
    if (v.failed !== null) {
      return outcome({ failed: v.failed });
    }
    outputs.answered(); // a linter that is missing is an answer
    return outcome({ findings: notInstalled(input, t) });
  }
  const version = v.version;
  const installed = biomeUnsupported(version);
  if (installed !== null) {
    return outcome({ failed: unsupportedBiome(installed) });
  }

  const cmd = command(t);
  let c: ContainerResult;
  try {
    c = await runLintContainer(signal, input, "lint-biome", cmd);
  } catch (err) {
    return outcome({ failed: failedToRun({ status: StatusToolError }, err) });
  }
  const record: LintRecord = {
    name: t.name,
    version,
    command: cmd,
    exit_code: c.exitCode,
    override: "",
  };
  const out = outcome({ record });
  if (c.oomKilled || c.exitCode > 1) {
    out.failed = brokenRun(input, t.name, "the lint run", c, cmd);
    return out;
  }

  let call = "lint-biome";
  let report = readBiomeReport(input, c);
  let retried = false;
  // Biome that printed no report did not get as far as linting. When it says
  // that the VCS integration failed, the missing .git folder of the Snapshot
  // is the likely cause: it runs once more without the integration.
  if (
    report instanceof UnreadableOutput &&
    printedNoReport(c) &&
    vcsProblem(goString(c.stderr))
  ) {
    const retryCmd = [
      "node",
      t.bin,
      "lint",
      biomeNoVCS,
      "--reporter=json",
      ".",
    ];
    try {
      c = await runLintContainer(signal, input, "lint-biome-novcs", retryCmd);
    } catch (err) {
      return outcome({ failed: failedToRun({ status: StatusToolError }, err) });
    }
    record.command = retryCmd;
    record.exit_code = c.exitCode;
    if (c.oomKilled || c.exitCode > 1) {
      out.failed = brokenRun(input, t.name, "the lint run", c, retryCmd);
      return out;
    }
    call = "lint-biome-novcs";
    retried = true;
    report = readBiomeReport(input, c);
  }

  if (
    report instanceof UnreadableOutput &&
    c.exitCode === 1 &&
    printedNoReport(c) &&
    biomeConfigDiagnostic(goString(c.stderr))
  ) {
    // Biome says in its own words that it cannot use the configuration; the
    // project's own lint would fail in the same way. That is its answer.
    outputs.answered();
    out.findings = [
      lintProjectError(
        input,
        t.name,
        "biome-config-error",
        "Biome failed with the project's configuration",
        `Biome ${shownWord(version, "version")} exited with ${String(c.exitCode)} before it could lint: ${firstBiomeError(input, goString(c.stderr))}`,
        // The diagnostic is at the start; a long list of known keys follows.
        redactedShorten(input.redactor, trimSpace(goString(c.stderr)), 3900),
        biomeConfigFile(input),
      ),
    ];
    return out;
  }

  const found = outputs.read(t.name, call, c, () => {
    if (report instanceof UnreadableOutput) {
      throw report;
    }
    return report;
  });
  if (found === undefined) {
    return out;
  }
  out.findings = found.findings;
  out.notPrinted = found.notPrinted;
  if (found.crashes > 0) {
    out.crashed = biomeCrashed(input, version, call, c, found.crashes);
  }
  if (retried) {
    record.override =
      "VCS integration was switched off with " +
      biomeNoVCS +
      ", because the configuration failed without the .git folder, which the Snapshot does not contain";
    out.limitations.push(
      newLimitation({
        reason_code: "biome_vcs_disabled",
        check_id: lintExistingID,
        message:
          "Biome's configuration failed without the project's .git folder, so the adapter ran it once more with " +
          biomeNoVCS +
          ". Diagnostics that depend on the VCS integration, such as files the VCS ignores, may differ from the project's own run.",
      }),
    );
  }
  return out;
}

/** unsupportedBiome is the Result of a Biome whose version the reader does not cover. */
function unsupportedBiome(u: BiomeUnsupported): Result {
  return { status: StatusUnsupported, reasonCode: u.code, reason: u.reason };
}

/**
 * biomeCrashed is the Result of a Biome that reported internal errors: a tool
 * problem, not a defect of the project. Biome's raw output is kept, because
 * the diagnostics that blame the Run or Biome itself are no Finding.
 */
function biomeCrashed(
  input: Input,
  version: string,
  call: string,
  c: ContainerResult,
  crashes: number,
): Result {
  const artifacts = rawOutputArtifacts(
    lintExistingID,
    input.context.id,
    call,
    c,
  );
  const what =
    crashes === 1 ? "an internal error" : `${String(crashes)} internal errors`;
  return {
    status: StatusToolError,
    reasonCode: "linter_crashed",
    reason:
      `Biome ${shownWord(version, "version")} reported ${what} while it linted: ` +
      "that is a failure of the linter, not a defect of the project, so no Finding was made from it. " +
      `The raw stdout and stderr of Biome are in ${artifacts.map((a) => quote(a.path)).join(", ")}.`,
    artifacts,
  };
}

/** firstBiomeError is the first line of Biome's stderr that names the error. */
function firstBiomeError(input: Input, stderr: string): string {
  for (const raw of stderr.split("\n")) {
    const line = trimSpace(raw);
    if (line.startsWith("×")) {
      return redactedTitle(input.redactor, trimSpace(line.slice(1)));
    }
  }
  return firstLine(input, stderr);
}
