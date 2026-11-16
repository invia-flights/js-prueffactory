// What the Mocha and the node:test run of tests.existing have in common
// (Go: tests_existing_suite.go): the container that runs the suite with our
// reporter, and the way the run ended.
import { RunnerMocha, type Suite } from "../discovery/discovery.ts";
import type { ContainerResult, ContainerSpec } from "../docker/driver.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import { quote } from "../resultset/quote.ts";
import {
  ConfidenceConfirmed,
  type Finding,
  KindDefect,
  type Limitation,
  SeverityError,
  StatusCompleted,
  StatusPartial,
} from "../resultset/types.ts";
import {
  type ReasonCode,
  testResultsIncomplete,
} from "../resultset/reason_codes.ts";
import { newFinding } from "../resultset/zero.ts";
import { ContainerMemoryMB } from "../toolset/toolset.ts";
import { failedToRun } from "./helper_result.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { commandLogArtifact } from "./package_install.ts";
import { workMount, workPath } from "./install_support.ts";
import { addWarningsEnv, recordSuiteRun } from "./runtime_warnings.ts";
import { startServices } from "./services.ts";
import { stoppedByTheTool } from "./test_agreement.ts";
import { type Judgement, judge } from "./test_agreement.ts";
import type { SuiteEvents } from "./test_events.ts";
import { sourceSpecLimitations } from "./test_files_probe.ts";
import { eventGapLimitations, eventGapText } from "./test_visibility.ts";
import {
  runnerName,
  suiteResults,
  testFileUnknownLimitation,
} from "./test_report.ts";
import { addCoverage } from "./tests_coverage.ts";
import {
  eventsFile,
  eventsMount,
  outputText,
  readEvents,
} from "./tests_existing.ts";
import { testArtifactCheck, testLogPath, testLogStem } from "./tests_repeat.ts";
import { ToolOutputs } from "./tool_output.ts";
import { testsExistingID } from "./names.ts";
import { appendAll } from "../gocompat/append.ts";

/**
 * reporterSettingsPath is the file next to the reporters in the test
 * container with the settings that a limit of the Run gives them (the
 * waiting time reporterQuietMs). The reporters read it once, when they load.
 */
export const reporterSettingsPath = "/jspf/reporter-settings.json";

/** reporterSettings is the text of the settings file for the Run's limits. */
function reporterSettings(input: Input): Buffer {
  return Buffer.from(
    JSON.stringify({ reporterQuietMs: input.limits.reporterQuietMs }) + "\n",
  );
}

/** SuiteLaunch is what differs between runners when the suite's container is started. */
export interface SuiteLaunch {
  /** cmd is the command of the run, before c8 is put around it. */
  cmd: string[];
  /**
   * native is the start of the command that re-runs one test with the
   * project's own tools.
   */
  native: string[];
  /** overrides are the Limitations for what differs from the project's command. */
  overrides: Limitation[];
  /** reporterPath and reporter are our reporter file and where it is copied. */
  reporterPath: string;
  reporter: Uint8Array;
  /** eventLimitations are further Limitations that depend on the events. */
  eventLimitations: ((ev: SuiteEvents) => Limitation[]) | null;
}

/**
 * Launched is how a launch ended: done is the Result to return when the run
 * could not be performed at all; otherwise c and ev are the container's
 * result and the events.
 */
export type Launched =
  | { done: Result; c?: undefined; ev?: undefined }
  | { done: null; c: ContainerResult; ev: SuiteEvents };

/**
 * launchSuite starts the project's Services, runs the suite in a container
 * with the reporter and reads what the reporter recorded, however the run
 * ended. It fills res with the command, Limitations, Services, coverage,
 * test cases, Findings and Inventory.
 */
export async function launchSuite(
  signal: AbortSignal,
  input: Input,
  res: Result,
  l: SuiteLaunch,
): Promise<Launched> {
  const pkg = input.context.package;
  const tc = input.suite();
  const node = input.context.node;
  const drv = input.docker;
  if (pkg === null || tc === null || node === null || drv === null) {
    return { done: failedToRun(res, new Error("there is no Docker driver")) };
  }
  const image = node.image;
  const suffix = input.suiteSuffix();
  res.command = l.cmd;
  res.limitations = l.overrides;

  // Fresh Services of the suite's own, on a network of their own.
  const services = await startServices(signal, input, suffix);
  try {
    res.services = services.reports;
    if (services.fail !== null) {
      services.fail.limitations = res.limitations;
      return { done: services.fail };
    }

    let events: string;
    try {
      events = await drv.createVolume(signal, "events-" + suffix);
    } catch (err) {
      return { done: failedToRun(res, err) };
    }
    const env: Record<string, string> = {};
    for (const k of sortStrings([...tc.env.keys()])) {
      env[k] = tc.env.get(k) ?? "";
    }
    env.JSPF_EVENTS = eventsFile;
    const endMarker = addWarningsEnv(input, env);
    const base: ContainerSpec = {
      name: "tests-" + suffix,
      image,
      cmd: l.cmd,
      env,
      workDir: workPath(pkg),
      network: services.network,
      mounts: [
        { volume: input.workVolume, path: workMount },
        { volume: events, path: eventsMount },
      ],
      files: [
        { path: l.reporterPath, mode: 0o644, content: Buffer.from(l.reporter) },
        {
          path: reporterSettingsPath,
          mode: 0o644,
          content: reporterSettings(input),
        },
      ],
      endMarker,
    };
    // c8 around the runner when tests.coverage is selected
    const [spec, coverage] = addCoverage(input, base);
    res.coverage = coverage;
    res.command = [...(spec.cmd ?? [])];
    let c: ContainerResult | null = null;
    let runErr: unknown = null;
    try {
      c = await drv.runContainer(signal, spec);
    } catch (err) {
      runErr = err;
    }

    // Whatever the reporter recorded stays, however the run ended.
    const ev = await readEvents(input, image, events, suffix);
    recordSuiteRun(input, res, ev, c);
    const limitations = res.limitations;
    if (l.eventLimitations !== null) {
      appendAll(limitations, l.eventLimitations(ev));
    }
    appendAll(limitations, eventGapLimitations(input, ev));
    appendAll(limitations, sourceSpecLimitations(input, ev));
    // A run whose failure the events do not hold (the agreement rule) leaves
    // its tests without a result for that reason, not for a filter's.
    const lostExit =
      c !== null && judgeSuite(input, ev, c) === "results_lost"
        ? c.exitCode
        : null;
    const sr = suiteResults(input, ev, l.native, lostExit);
    appendAll(
      limitations,
      testFileUnknownLimitation(input, sr.testsWithoutFile),
    );
    res.findings = sr.findings;
    res.inventory = {
      tests: [sr.inventory],
      test_suites: [],
      test_files: sr.files,
      suppressions: [],
      file_hashes: [],
      size: [],
      moved_test_files: [],
    };
    res.testCases = sr.testCases;
    if (c === null) {
      // The time limit, a cancellation or a Docker error ended the run
      // without a result of the container: the process did not end by
      // itself, so Node wrote no coverage that could be trusted, and a
      // report over the empty volume would list every file with 0 hits.
      if (coverage !== null) {
        coverage.endedFromOutside = true;
      }
      return { done: failedToRun(res, runErr) };
    }
    if (coverage !== null && endedFromOutside(c, ev)) {
      coverage.endedFromOutside = true;
    }
    return { done: null, c, ev };
  } finally {
    await services.stop();
  }
}

/**
 * endedFromOutside says that the test process did not end by itself: the host
 * stopped it after its grace period, the kernel killed it for its memory, or
 * a signal ended it before the reporter's end event. Node writes coverage data
 * only when a process ends by itself. An exit code above 128 after the end
 * event can be Mocha's own: it exits with the number of failed tests.
 */
export function endedFromOutside(c: ContainerResult, ev: SuiteEvents): boolean {
  return stoppedByTheTool(c) || (c.exitCode > 128 && !ev.ended);
}

/**
 * SuiteEnd says how a suite run that did start ended, for the cases that
 * differ between runners.
 */
export interface SuiteEnd {
  /**
   * noEvents is the Reason when the runner exited cleanly without running
   * anything or writing an event.
   */
  noEvents: string;
  /**
   * notStarted gives the Findings and Limitations when the runner stopped
   * before it ran any test; aborted gives the Finding when it stopped later.
   */
  notStarted: () => [Finding[], Limitation[]];
  aborted: () => Finding;
}

/**
 * finishSuite adds the command log and sets the status of a finished run.
 * The events and the end of the process have to agree (test_agreement.ts): a
 * run that ended its events is completed, unless the process exited by
 * itself with a failure code and no failure was recorded, which makes it
 * partial with the Gate test-failures-not-recorded. A run that started and
 * did not end is a Gate Finding, unless the process ended itself with exit
 * code 0 after every announced test had passed, which is completed with a
 * Limitation. An out-of-memory run is partial, and a run with no events is a
 * tool error.
 */
export function finishSuite(
  input: Input,
  res: Result,
  ev: SuiteEvents,
  c: ContainerResult,
  end: SuiteEnd,
): void {
  const logPath = testLogPath(input);
  (res.artifacts ??= []).push(
    commandLogArtifact(input.redactor, logPath, res.command ?? [], c),
  );
  res.status = StatusCompleted;
  const verdict = judgeSuite(input, ev, c);
  if (verdict === "results_lost") {
    res.status = StatusPartial;
    res.reasonCode = testResultsIncomplete;
    res.reason = `the test process of Suite ${suiteName(input)} exited with code ${String(c.exitCode)} after the run ended, but no failing test was recorded, so the results of the run are incomplete`;
    (res.findings ??= []).push(resultsLostFinding(input, c));
    return;
  }
  if (ev.ended && !ev.incomplete) {
    return;
  }
  if (verdict === "exited_early") {
    (res.limitations ??= []).push({
      reason_code: "test_process_exited_early",
      message: `The test process of Suite ${suiteName(input)} ended itself with exit code 0 before the runner finished. Every announced test had passed. Open resources are not known for this run.`,
      check_id: testsExistingID,
      path: input.manifestPath(),
    });
    return;
  }
  if (ev.incomplete) {
    // Part of the event file was not read, so the missing end event, a test
    // without a result and a run without any event line that could be read
    // say nothing about the run. No Gate and no never_run result is derived
    // from the gap (the Limitation test_events_skipped has the numbers).
    res.status = StatusPartial;
    res.reasonCode = "test_events_incomplete";
    res.reason = `the tool could not read the whole test event file (${eventGapText(ev)}), so the counts of tests are lower bounds${c.oomKilled ? `; the test process also ran out of its ${String(ContainerMemoryMB)} MB of memory` : ""}`;
  } else if (c.oomKilled) {
    res.status = StatusPartial;
    res.reasonCode = "out_of_memory";
    res.reason = `the test process ran out of its ${String(ContainerMemoryMB)} MB of memory, so the tests not yet run are reported as never run`;
  } else if (!ev.started && c.exitCode === 0) {
    // The runner exited cleanly and the reporter's file holds no event line,
    // not even a started one: the output of the reporter cannot be read, and
    // that says nothing about the project's tests. A tool problem, with the
    // raw output kept: the runner's streams are in the command log added
    // above, so only the event file is stored besides it, when it has
    // content. The files are named by the run (the command log's name), so
    // the suites of a package and the repeat runs of other Checks never
    // write the same path.
    const outputs = new ToolOutputs(testArtifactCheck(input), input.context.id);
    outputs.rejectLogged(
      "the test reporter",
      testLogStem(input),
      logPath,
      "its event file holds no event line",
      "",
      ev.raw.length > 0 ? [{ name: "events.jsonl", content: ev.raw }] : [],
    );
    outputs.apply(res);
    res.reason = `${res.reason ?? ""} ${end.noEvents}.`;
  } else if (!ev.started) {
    const [findings, limitations] = end.notStarted();
    appendAll((res.findings ??= []), findings);
    appendAll((res.limitations ??= []), limitations);
  } else {
    (res.findings ??= []).push(end.aborted());
  }
}

/** judgeSuite applies the agreement rule to the run of the Suite the Input is bound to. */
function judgeSuite(
  input: Input,
  ev: SuiteEvents,
  c: ContainerResult,
): Judgement {
  return judge(ev, c, input.suite()?.runner === RunnerMocha);
}

/** suiteName is the name of the Suite the Input is bound to, as a code span. */
function suiteName(input: Input): string {
  const s = input.suite();
  return quote(s?.origin ?? "");
}

/**
 * resultsLostFinding is the Gate Finding of a run whose runner knows of a
 * failure that the events do not hold: the process exited by itself with a
 * non-zero code after the end event, with no failure recorded. Its texts are
 * fixed, apart from the exit code; Evidence is the tail of the command log,
 * and the location is the package's manifest.
 */
function resultsLostFinding(input: Input, c: ContainerResult): Finding {
  const rule = "test-failures-not-recorded";
  const manifest = input.manifestPath();
  return newFinding({
    check_id: testsExistingID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(testsExistingID, rule, manifest, ""),
    kind: KindDefect,
    severity: SeverityError,
    confidence: ConfidenceConfirmed,
    gate: true,
    title: "The test run failed, but no failing test was recorded",
    message: `The test process exited with code ${String(c.exitCode)} after the runner reported the end of the run, but no failing test, hook or test file was recorded, so results were lost, for example because test code replaced the file system or the process crashed after the last test. The tests that have a result are counted, and the Suite does not count as passed.`,
    locations: [input.location("primary", manifest, 0, 0)],
    evidence: [
      untrusted("tool_output", outputText(input, c), runnerName(input)),
    ],
    reproduction: input.reproduction(testsExistingID),
    limitations: [],
  });
}

/**
 * nativeEnvPrefix starts the command that re-runs one test with the
 * project's own tools: `env K=V …` for the environment variables of its test
 * command.
 */
export function nativeEnvPrefix(tc: Suite): string[] {
  if (tc.env.size === 0) {
    return [];
  }
  return [
    "env",
    ...sortStrings([...tc.env.keys()]).map(
      (k) => k + "=" + (tc.env.get(k) ?? ""),
    ),
  ];
}

/**
 * overrideLimitations lists every way a run differs from the project's own
 * command, so nobody mistakes the Report for a run of `npm test`: first the
 * general note, then each argument that was not passed on (perArgument gets
 * the argument as a code span), then a dropped wrapper such as c8.
 */
export function overrideLimitations(
  input: Input,
  tc: Suite,
  general: string,
  perArgument: (arg: string) => string,
  overrides: readonly string[],
): Limitation[] {
  const manifest = input.manifestPath();
  const add = (code: ReasonCode, message: string): Limitation => ({
    reason_code: code,
    message,
    check_id: testsExistingID,
    path: manifest,
  });
  const out = [add("test_command_override", general)];
  for (const o of overrides) {
    out.push(add("test_command_override", perArgument(quote(o))));
  }
  if (tc.dropped !== "") {
    out.push(
      add(
        "test_wrapper_dropped",
        `The test script starts with ${quote(tc.dropped)}, which is not run: coverage is measured by tests.coverage.`,
      ),
    );
  }
  return out;
}
