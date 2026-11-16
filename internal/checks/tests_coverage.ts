// tests.coverage (Go: tests_coverage.go) and the one run of a package's
// suites that it shares with tests.existing.
import type { ContainerSpec } from "../docker/driver.ts";
import { ContainerInterrupted, NetworkNone } from "../docker/driver.ts";
import { isDeadline, withTimeout } from "../gocompat/context.ts";
import { minute, second } from "../gocompat/time.ts";
import {
  NotApplicable,
  StatusBudgetExhausted,
  StatusCancelled,
  StatusCompleted,
  StatusInfrastructureError,
  StatusPartial,
  StatusToolError,
  StatusUnsupported,
  type Metric,
  type Tool,
} from "../resultset/types.ts";
import { newArtifact, newMetric } from "../resultset/zero.ts";
import { npmTool } from "../toolset/npmtools.ts";
import { MountPath } from "../toolvolume/toolvolume.ts";
import { type Check, register } from "./check.ts";
import type { Input, Result } from "./input.ts";
import { workMount, workPath } from "./install_support.ts";
import { selected } from "./selection.ts";
import { shownWord } from "./shown_text.ts";
import { Shared } from "./shared.ts";
import { runSuites, suiteCount } from "./test_suites.ts";
import {
  c8Bin,
  c8ConfigPath,
  coverageConfig,
  coverageEnvName,
  coverageFilesFile,
  coverageMount,
  coverageSummaryFile,
  coverageTmp,
  repeatCoverageTmp,
} from "./tests_coverage_config.ts";
import {
  type Coverage,
  coverageKinds,
  interpretCoverage,
  noteFailures,
  testsCoverageID,
} from "./tests_coverage_report.ts";
import { runnable, testsExisting, testsUnsupported } from "./tests_existing.ts";
import {
  type RawFile,
  requireShape,
  shape,
  ToolOutputs,
  UnreadableOutput,
  outputCut,
  rawOutputArtifacts,
  tooLargeSummary,
} from "./tool_output.ts";
import { redactedErrorText, redactedOneLineTail } from "./cut_redacted.ts";
import { quote } from "../resultset/quote.ts";
import { testsExistingID } from "./names.ts";
import { errorMessage } from "../gocompat/errors.ts";
import {
  coverageNotWritten,
  type ReasonCode,
} from "../resultset/reason_codes.ts";

export { testsCoverageID };

/**
 * testsCoverage reports the line, branch and function Coverage of a
 * package's own test run. It does not run the suite a second time: the
 * suite's one run is shared with tests.existing (see sharedSuite), and when
 * tests.coverage is selected, Node writes raw V8 coverage while the runner of
 * that run goes on (see addCoverage), and c8 from the toolset builds the
 * report afterwards. Whichever of the two Checks starts first performs the run; the other
 * reads its result.
 *
 * Coverage is a measurement. It has no Findings and no Gates. A suite with
 * failing tests still has coverage, and its metrics carry a note.
 */
export const testsCoverage: Check = {
  applicability(p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "tests.coverage measures the tests of a package, and this is the project Context",
      ];
    }
    return testsExisting.applicability(p, c);
  },

  unsupported: testsUnsupported,

  prerequisites(c) {
    return testsExisting.prerequisites?.(c) ?? [];
  },

  usesWorkingCopy() {
    return true;
  },

  images(c) {
    return testsExisting.images?.(c) ?? [];
  },

  /**
   * usesServices: when this Check performs the suite's run, the suite gets
   * the project's test Services like it does for tests.existing.
   */
  usesServices(c) {
    return testsExisting.usesServices?.(c) ?? false;
  },

  /** usesToolset says that c8 comes from the toolset volume. */
  usesToolset(c) {
    return runnable(c);
  },

  async run(signal, input) {
    return coverageResult(input, await sharedSuite(signal, input));
  },
};

register(testsCoverageID, testsCoverage);

/**
 * sharedSuite returns the one run of the package's suites in the Context
 * (all of them, in list order, see runSuites), performing it if neither
 * tests.existing nor tests.coverage has. Unlike a result that depends on the
 * caller's limit, the suite's result is kept even when the run was cut
 * short, because it says what the tests did, and running the tests again
 * would take as long again.
 */
export async function sharedSuite(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const shared = input.shared ?? new Shared();
  return shared.do(
    signal,
    "tests.existing/" + input.context.id,
    async (s): Promise<[Result, boolean]> => [await runSuites(s, input), true],
  );
}

/** CoverageRun is what a suite run recorded for coverage. */
export interface CoverageRun {
  /**
   * unavailable says why c8 could not wrap the run; the tests ran without
   * it. unavailableCode is the reason code of the Check then,
   * "toolset_unavailable" when empty.
   */
  unavailable: string;
  unavailableCode: ReasonCode | "";
  /**
   * summary and perFile are c8's JSON summary and per-file JSON, null when
   * c8 wrote none.
   */
  summary: Uint8Array | null;
  perFile: Uint8Array | null;
  /**
   * endedFromOutside is set on the run of one suite when its test process was
   * stopped from outside or died, so that Node wrote no coverage data.
   */
  endedFromOutside?: boolean;
  /**
   * notWritten, on the run of a package (see sharedCoverage), names the
   * suites with endedFromOutside: the package has no percentages then, and no
   * c8 report was built.
   */
  notWritten?: string[];
  /**
   * cut is set when one of the two files was larger than the Docker wrapper
   * keeps: c8's report cannot be read whole.
   */
  cut?: CutFile;
  /**
   * notBuilt is set when the report was not built because the Run was over
   * when the suites were: the user interrupted it, or the Budget ended.
   * Building it can take minutes, and the Report must be written at once.
   */
  notBuilt?: "interrupt" | "budget";
  /**
   * reportFailure is set when `c8 report` itself failed: it exited with an
   * error, ran into its time limit or could not be run. summary is null then.
   */
  reportFailure?: ReportFailure;
}

/**
 * ReportFailure is what is known of a c8 report that failed (spec 25,
 * ticket 17): its exit code, whether it ran into its time limit, and what it
 * printed until then. The text is the tool's, so it reaches the Report only
 * through the Redactor's cuts (see reportFailureReason).
 */
export interface ReportFailure {
  /** exitCode is the exit code of c8, null when it did not end by itself. */
  readonly exitCode: number | null;
  /** timedOut is true when c8 was stopped at coverageReportTimeout. */
  readonly timedOut: boolean;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  /** error is the text of the error that kept the container from running, "" when it ran. */
  readonly error: string;
}

/** CutFile is a file of c8 that was read beyond the limit: its name and the part kept. */
export class CutFile {
  readonly file: string;
  readonly start: Uint8Array;
  constructor(file: string, start: Uint8Array) {
    this.file = file;
    this.start = start;
  }
}

/**
 * wantsCoverage says whether the run is to be measured: tests.coverage is in
 * the Selection, and the run is not a repeat run.
 */
export function wantsCoverage(input: Input): boolean {
  if (input.repeat !== null) {
    return false; // a repeat run is never measured
  }
  return selectedForCoverage(input);
}

/**
 * selectedForCoverage says whether the first run is measured: tests.coverage
 * is in the Selection. A Repeat run has the first run's environment (see
 * addCoverage) when it is.
 */
function selectedForCoverage(input: Input): boolean {
  return input.selection === null || selected(input.selection, testsCoverageID);
}

function unavailable(why: string, code: ReasonCode | "" = ""): CoverageRun {
  return {
    unavailable: why,
    unavailableCode: code,
    summary: null,
    perFile: null,
  };
}

/**
 * addCoverage makes a suite container write raw V8 coverage when the run is
 * to be measured: Node itself writes it, into the package's one coverage
 * volume (see withCoverageLocation), when its process ends by itself. No c8
 * stands around the runner, so nothing but the project's process runs
 * between the end of the runner and the end of the container (ticket 09,
 * finding T12). It returns the spec to run with what the run needs to
 * remember (null when the run is not measured).
 */
export function addCoverage(
  input: Input,
  spec: ContainerSpec,
): [ContainerSpec, CoverageRun | null] {
  if (input.repeat !== null) {
    // A Repeat run has the first run's environment, so that a test that
    // fails only while V8 collects coverage is not called flaky (spec 17,
    // decision 5): the same switch of Node, with a folder of its own inside
    // the container that nobody reads. No coverage volume is mounted, and no
    // c8 report is built for it.
    if (!selectedForCoverage(input)) {
      return [spec, null];
    }
    return [
      { ...spec, env: { ...spec.env, [coverageEnvName]: repeatCoverageTmp } },
      null,
    ];
  }
  if (!wantsCoverage(input)) {
    return [spec, null];
  }
  if (input.toolsetVolume === "") {
    return [
      spec,
      unavailable(
        "the toolset volume with c8 could not be prepared: " +
          input.toolsetError,
        input.toolsetErrorCode,
      ),
    ];
  }
  if (input.coverageVolume === "") {
    const why =
      input.coverageError === ""
        ? "there is no volume for the raw coverage"
        : input.coverageError;
    return [spec, unavailable(why, "coverage_location_unavailable")];
  }
  if (input.context.package === null) {
    return [spec, unavailable("the Context has no package")];
  }
  return [
    {
      ...spec,
      // Set after the project's own variables: the raw coverage of every
      // suite goes to the one directory the report reads.
      env: { ...spec.env, [coverageEnvName]: coverageTmp },
      mounts: [
        ...(spec.mounts ?? []),
        { volume: input.coverageVolume, path: coverageMount },
      ],
    },
    { unavailable: "", unavailableCode: "", summary: null, perFile: null },
  ];
}

/**
 * withCoverageLocation returns the Input for the run of all suites of the
 * package. When tests.coverage is selected it holds the one run-owned volume
 * that every suite writes its raw V8 coverage into, or says why there is
 * none.
 */
export async function withCoverageLocation(
  signal: AbortSignal,
  input: Input,
): Promise<Input> {
  const run = input.forSuite(input.suiteIndex);
  if (!wantsCoverage(input)) {
    return run;
  }
  try {
    run.coverageVolume = await hooks.createVolume(signal, input);
  } catch (err) {
    run.coverageError =
      "the volume for the raw coverage could not be created: " +
      errorMessage(err);
  }
  return run;
}

/**
 * sharedCoverage is what the runs of the suites recorded for coverage, as
 * one: when any suite was measured, one c8 report over the raw coverage of
 * all of them. It is null when no suite reached its tests. The report is
 * built whatever became of the suites, because their raw coverage is in the
 * volume however their runs ended.
 */
export async function sharedCoverage(
  signal: AbortSignal,
  input: Input,
  parts: readonly Result[],
): Promise<CoverageRun | null> {
  let measured = false;
  const notWritten: string[] = [];
  const suites = input.context.package?.tests?.suites ?? [];
  for (const [i, p] of parts.entries()) {
    const cov = p.coverage ?? null;
    if (cov === null) {
      continue;
    }
    if (cov.unavailable !== "") {
      return cov;
    }
    measured = true;
    if (cov.endedFromOutside === true) {
      notWritten.push(suites[i]?.origin ?? "");
    }
  }
  if (!measured) {
    return null;
  }
  const over = input.endedBy();
  if (over !== null) {
    return {
      unavailable: "",
      unavailableCode: "",
      summary: null,
      perFile: null,
      notBuilt: over,
    };
  }
  if (notWritten.length > 0) {
    // The data of a process that was stopped from outside is missing, and a
    // report over what the others wrote would list its files with 0 hits.
    return {
      unavailable: "",
      unavailableCode: "",
      summary: null,
      perFile: null,
      notWritten,
    };
  }
  const [summary, perFile, cut, reportFailure] = await hooks.buildReport(
    signal,
    input,
  );
  return {
    unavailable: "",
    unavailableCode: "",
    summary,
    perFile,
    ...(cut === undefined ? {} : { cut }),
    ...(reportFailure === undefined ? {} : { reportFailure }),
  };
}

/**
 * CoverageHooks are the two steps of coverage that need a daemon. Tests
 * replace them with useCoverageHooks (Go: the createCoverageVolume and
 * buildCoverageReport variables).
 */
export interface CoverageHooks {
  createVolume: (signal: AbortSignal, input: Input) => Promise<string>;
  buildReport: (signal: AbortSignal, input: Input) => Promise<BuiltReport>;
}

/**
 * BuiltReport is what building the report left: c8's two files (null when it
 * wrote none), the file that was too large to keep whole, and what is known
 * of a report that failed.
 */
type BuiltReport = readonly [
  Uint8Array | null,
  Uint8Array | null,
  (CutFile | undefined)?,
  ReportFailure?,
];

const hooks: CoverageHooks = {
  createVolume: createCoverageVolume,
  buildReport: buildCoverageReport,
};

/** useCoverageHooks replaces some hooks and returns the function that restores them. */
export function useCoverageHooks(replace: Partial<CoverageHooks>): () => void {
  const old = { ...hooks };
  Object.assign(hooks, replace);
  return () => {
    Object.assign(hooks, old);
  };
}

/**
 * createCoverageVolume makes the volume for the raw coverage of the suites
 * of one package.
 */
async function createCoverageVolume(
  signal: AbortSignal,
  input: Input,
): Promise<string> {
  if (input.docker === null) {
    throw new Error("there is no Docker driver");
  }
  return input.docker.createVolume(
    signal,
    "coverage-" + input.context.id.toLowerCase(),
  );
}

/**
 * coverageReportTimeout is how long the one c8 report over all suites gets.
 * It does not depend on the Check's own signal: the raw coverage is there
 * after a time limit of the suites as well. It ends with the Run and with the
 * Budget, though, and is not started after either (see sharedCoverage).
 */
export const coverageReportTimeout = 5n * minute;

/**
 * buildCoverageReport runs `c8 report` over the raw coverage in the Input's
 * coverage volume, with the Working copy mounted read-only for the files no
 * suite loaded (--all), and reads the JSON summary and the per-file JSON.
 * Both are null when c8 wrote none.
 */
async function buildCoverageReport(
  _signal: AbortSignal,
  input: Input,
): Promise<BuiltReport> {
  const pkg = input.context.package;
  const node = input.context.node;
  const drv = input.docker;
  if (pkg === null || node === null || drv === null) {
    return [null, null];
  }
  const image = node.image;
  const suffix = input.context.id.toLowerCase();
  const r = withTimeout(input.budgetSignal, coverageReportTimeout);
  try {
    const c = await drv.runContainer(r.signal, {
      name: "coveragereport-" + suffix,
      image,
      cmd: ["node", c8Bin, "report", "--config", c8ConfigPath],
      workDir: workPath(pkg),
      network: NetworkNone,
      mounts: [
        { volume: input.workVolume, path: workMount, readOnly: true },
        { volume: input.toolsetVolume, path: MountPath, readOnly: true },
        { volume: input.coverageVolume, path: coverageMount },
      ],
      files: [
        {
          path: c8ConfigPath,
          mode: 0o644,
          content: coverageConfig(input.project, pkg),
        },
      ],
    });
    if (c.exitCode !== 0) {
      return [
        null,
        null,
        undefined,
        {
          exitCode: c.exitCode,
          timedOut: false,
          stdout: c.stdout,
          stderr: c.stderr,
          error: "",
        },
      ];
    }
  } catch (err) {
    // The Run's own end (the user's interrupt, the Budget) is not a failure
    // of c8: sharedCoverage does not start a report after it, and the engine
    // words a Check that it cuts short.
    if (input.budgetSignal.aborted) {
      return [null, null];
    }
    const kept = err instanceof ContainerInterrupted;
    return [
      null,
      null,
      undefined,
      {
        exitCode: null,
        timedOut: isDeadline(r.signal),
        stdout: kept ? err.stdout : new Uint8Array(),
        stderr: kept ? err.stderr : new Uint8Array(),
        error: kept ? "" : errorMessage(err),
      },
    ];
  } finally {
    r.cancel();
  }
  const summary = await readVolumeFile(
    input,
    image,
    input.coverageVolume,
    "coverage-summary-" + suffix,
    coverageSummaryFile,
  );
  if (summary instanceof CutFile) {
    return [null, null, summary];
  }
  const perFile =
    summary === null
      ? null
      : await readVolumeFile(
          input,
          image,
          input.coverageVolume,
          "coverage-files-" + suffix,
          coverageFilesFile,
        );
  if (perFile instanceof CutFile) {
    return [null, null, perFile];
  }
  return [summary, perFile];
}

async function readVolumeFile(
  input: Input,
  image: string,
  volume: string,
  name: string,
  file: string,
): Promise<Buffer | CutFile | null> {
  const drv = input.docker;
  if (drv === null) {
    return null;
  }
  const r = withTimeout(input.budgetSignal, 60n * second);
  try {
    const c = await drv.runContainer(r.signal, {
      name,
      image,
      cmd: ["cat", file],
      mounts: [{ volume, path: coverageMount, readOnly: true }],
      network: NetworkNone,
    });
    if (c.exitCode !== 0) {
      return null;
    }
    return outputCut(c) ? new CutFile(file, c.stdout) : c.stdout;
  } catch {
    return null;
  } finally {
    r.cancel();
  }
}

const coverageCountShape = shape.object({
  total: shape.number,
  covered: shape.number,
});

/**
 * coverageSummaryShape is what c8's json-summary reporter documents, as far
 * as the Check relies on it: a total with the counts of each measure. The
 * entries of the files are read by interpretCoverage.
 */
const coverageSummaryShape = shape.object({
  total: shape.object({
    lines: coverageCountShape,
    branches: coverageCountShape,
    functions: coverageCountShape,
  }),
});

/**
 * readCoverage reads what c8 wrote. When it cannot, it returns the fixed
 * sentence that says what about the files could not be read, never text of
 * the files: the shape of the summary is checked first, and a summary with
 * the total c8 documents but entries of files that have no counts is told
 * apart from one that has no total.
 */
function readCoverage(
  summary: Uint8Array,
  perFile: Uint8Array | null,
  workDir: string,
  pkgPath: string,
): Coverage | string {
  try {
    requireShape("c8", summary, coverageSummaryShape);
  } catch (err) {
    return err instanceof UnreadableOutput
      ? err.summary
      : "it is not the JSON summary that c8 documents";
  }
  const measured = interpretCoverage(summary, perFile, workDir, pkgPath);
  if (measured.err === "") {
    return measured;
  }
  return measured.err.endsWith("has no total")
    ? "its JSON summary has no total"
    : "the entries of its files do not have the counts c8 documents";
}

/** coverageResult is the result of tests.coverage, from the suite's one run. */
export function coverageResult(input: Input, suite: Result): Result {
  const res: Result = { status: StatusCompleted };
  if (suite.command !== undefined) {
    res.command = suite.command;
  }
  if (suite.tool !== undefined) {
    res.tool = suite.tool;
  }
  if (input.selection !== null && !selected(input.selection, testsExistingID)) {
    // Nothing else reports this run: its Services and the overrides of the
    // project's command are reported here.
    if (suite.services !== undefined) {
      res.services = suite.services;
    }
    if (suite.limitations !== undefined) {
      res.limitations = suite.limitations;
    }
  }
  const cov = suite.coverage ?? null;
  const fromSuite = (): void => {
    res.status = suite.status;
    if (suite.reasonCode !== undefined) {
      res.reasonCode = suite.reasonCode;
    }
    if (suite.reason !== undefined) {
      res.reason = suite.reason;
    }
  };
  if (suite.status === StatusUnsupported) {
    fromSuite();
    return res;
  }
  if (cov === null) {
    // The suite stopped before its tests were run: the runner is not
    // installed, the Services did not come up, or there was no container.
    fromSuite();
    let why = suite.reason ?? "";
    for (const f of suite.findings ?? []) {
      if (f.gate && why === "") {
        why = f.title;
      }
    }
    res.metrics = unmeasuredCoverage(
      "the tests did not run, so there is no coverage: " + why,
    );
    return res;
  }
  if (cov.unavailable !== "") {
    res.status = StatusInfrastructureError;
    res.reasonCode =
      cov.unavailableCode === "" ? "toolset_unavailable" : cov.unavailableCode;
    res.reason = cov.unavailable;
    return res;
  }
  if (cov.notBuilt !== undefined) {
    // The engine words the reason of the status (the user's interrupt, or the
    // end of the Budget); the metrics say that nothing was measured.
    res.status =
      cov.notBuilt === "interrupt" ? StatusCancelled : StatusBudgetExhausted;
    res.metrics = unmeasuredCoverage(
      cov.notBuilt === "interrupt"
        ? "the Run was interrupted before the coverage report was built"
        : "the Budget ended before the coverage report was built",
    );
    return res;
  }
  res.tool = c8Tool(suite.tool ?? null);
  const tool = npmTool("c8");
  if (tool !== undefined) {
    res.contextTools = [
      { name: tool.name, version: tool.version, digest: tool.integrity },
    ];
  }

  if (cov.notWritten !== undefined) {
    const reason = notWrittenReason(cov.notWritten);
    res.status = StatusPartial;
    res.reasonCode = coverageNotWritten;
    res.reason = reason;
    res.metrics = unmeasuredCoverage(reason);
    return res;
  }
  if (cov.cut !== undefined) {
    // A file of c8 that was printed beyond the limit would be read in part.
    // The start of the file is kept; the reason names the file.
    const outputs = new ToolOutputs(testsCoverageID, input.context.id);
    outputs.rejectTooLarge(
      "c8",
      "c8",
      {
        stdout: cov.cut.start,
        stderr: new Uint8Array(),
        stdoutTruncated: true,
      },
      cov.cut.file,
    );
    outputs.apply(res);
    res.metrics = unmeasuredCoverage(
      `c8's ${cov.cut.file} is too large to read: ${tooLargeSummary}`,
    );
    return res;
  }
  if (cov.summary === null) {
    let reason = "c8 wrote no coverage report";
    if (suite.status !== StatusCompleted) {
      fromSuite();
      reason =
        "the test run did not finish, so c8 wrote no coverage report: " +
        (suite.reason ?? "");
    } else {
      res.status = StatusToolError;
      res.reasonCode = "no_coverage_output";
      res.reason = reason + " although the test run finished";
      if (cov.reportFailure !== undefined) {
        reportFailureReason(input, res, cov.reportFailure);
      }
    }
    res.metrics = unmeasuredCoverage(reason);
    return res;
  }
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("tests.coverage ran in a Context without a package");
  }
  // A summary that is not the JSON c8 documents says nothing about the
  // package: a tool problem, with the files c8 wrote kept as they are.
  const measured = readCoverage(
    cov.summary,
    cov.perFile,
    workPath(pkg),
    pkg.path,
  );
  if (typeof measured === "string") {
    const files: RawFile[] = [
      { name: "coverage-summary.json", content: cov.summary },
    ];
    if (cov.perFile !== null) {
      files.push({ name: "coverage-final.json", content: cov.perFile });
    }
    const outputs = new ToolOutputs(testsCoverageID, input.context.id);
    outputs.rejectFiles("c8", "c8", files, measured);
    outputs.apply(res);
    res.metrics = unmeasuredCoverage(
      `c8's JSON summary is not readable: ${measured}`,
    );
    return res;
  }
  const note = coverageNote(input, suite);
  if (note !== "") {
    noteFailures(measured, note);
  }
  res.status = StatusCompleted;
  res.metrics = measured.metrics;
  res.artifacts = [
    newArtifact({
      id: "files-" + input.context.id,
      path:
        "artifacts/" + testsCoverageID + "/" + input.context.id + "-files.json",
      media_type: "application/json",
      content: measured.filesDocument,
    }),
  ];
  return res;
}

/**
 * reportFailureReason adds what is known of a failed `c8 report` to the
 * reason of tests.coverage: its exit code or its time limit, and the end of
 * what it printed as one redacted line (spec 25, ticket 17, finding T16). The
 * whole output is kept as the two artifacts of the call, and the reason names
 * them.
 */
function reportFailureReason(
  input: Input,
  res: Result,
  failed: ReportFailure,
): void {
  const what = failed.timedOut
    ? `c8 report ran into its time limit of ${String(coverageReportTimeout / minute)} minutes and was stopped`
    : failed.exitCode === null
      ? `c8 report could not be run: ${redactedErrorText(input.redactor, failed.error, 200)}`
      : `c8 report exited with code ${String(failed.exitCode)}`;
  const outputText = Buffer.from(
    failed.stderr.length > 0 ? failed.stderr : failed.stdout,
  ).toString("utf8");
  const end = redactedOneLineTail(input.redactor, outputText, 300);
  const artifacts = rawOutputArtifacts(
    testsCoverageID,
    input.context.id,
    "c8-report",
    { stdout: failed.stdout, stderr: failed.stderr },
  );
  res.artifacts = [...(res.artifacts ?? []), ...artifacts];
  res.reason =
    `${res.reason ?? ""}. ${what}` +
    (end === "" ? "." : `; the end of its output: ${end}.`) +
    ` The raw stdout and stderr are in ${artifacts.map((a) => quote(a.path)).join(" and ")}.`;
}

/**
 * notWrittenReason is the fixed sentence for a package whose test process was
 * stopped from outside or died: the names of the suites go through the shown
 * text helper, nothing else of the project is in it.
 */
function notWrittenReason(suites: readonly string[]): string {
  const names = suites.map((s) => shownWord(s, "suite name"));
  const what =
    names.length === 1
      ? `the test process of Suite ${names[0] ?? ""} was`
      : `the test processes of Suites ${names.join(", ")} were`;
  return `${what} stopped from outside, and Node writes coverage data only when a process ends by itself`;
}

/**
 * c8Tool is the Tool of the Check: c8 and its version, because c8 builds
 * the report the Metrics come from. No c8 wraps the runner (ticket 09), so
 * its exit_code is not one of c8's: it is the exit code of the test runner of
 * the package's first Suite (the Tool of the shared run), null when that run
 * has none. The README says so next to the c8 report.
 */
function c8Tool(suite: Tool | null): Tool {
  const tool = npmTool("c8");
  return {
    name: "c8",
    version: tool === undefined ? null : tool.version,
    exit_code: suite?.exit_code ?? null,
  };
}

/**
 * unmeasuredCoverage is the three metrics of a package that could not be
 * measured: null, with the reason, never a made-up number.
 */
function unmeasuredCoverage(reason: string): Metric[] {
  return coverageKinds.map((k) =>
    newMetric({ name: k.name, unit: "percent", reason }),
  );
}

/**
 * coverageNote says what is wrong with the runs that coverage was measured
 * on: the problems of the suites together (see suiteNote) and the suites of
 * a package with several that did not get as far as their tests, whose
 * coverage is missing from the union.
 */
function coverageNote(input: Input, suite: Result): string {
  const parts: string[] = [];
  const note = suiteNote(suite);
  if (note !== "") {
    parts.push(note);
  }
  const results = suite.parts ?? [];
  if (results.length > 1) {
    const suites = input.context.package?.tests?.suites ?? [];
    for (const [i, p] of results.entries()) {
      const s = suites[i];
      if (
        (p.coverage ?? null) === null &&
        i < suiteCount(input.context.package) &&
        s !== undefined
      ) {
        parts.push(
          shownWord(s.origin, "suite name") +
            " did not run its tests, so what only it reaches is not counted",
        );
      }
    }
  }
  return parts.join("; ");
}

/**
 * suiteNote says what is wrong with the run that coverage was measured on,
 * or "" when nothing is.
 */
export function suiteNote(suite: Result): string {
  const parts: string[] = [];
  let failed = 0;
  for (const p of suite.inventory?.tests ?? []) {
    failed += p.failed;
  }
  let gates = 0;
  for (const f of suite.findings ?? []) {
    if (f.gate) {
      gates++;
    }
  }
  if (failed === 1) {
    parts.push("1 test failed");
  } else if (failed > 1) {
    parts.push(`${String(failed)} tests failed`);
  } else if (gates > 0) {
    parts.push(
      "the suite has failures (a failed hook, a test file that fails to load or a run that stopped early)",
    );
  }
  if (suite.status !== StatusCompleted) {
    parts.push("the test run did not finish: " + (suite.reason ?? ""));
  }
  return parts.join("; ");
}
