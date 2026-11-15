// tests.existing (Go: tests_existing.go): the project's own test suites,
// run the way the project runs them.
import { ruleRunnerNotInstalled, ruleTestFileLoadFailed } from "./names.ts";
import { readFileSync } from "node:fs";

import type {
  Context,
  Package,
  Project,
  Suite,
  Unsupported,
} from "../discovery/discovery.ts";
import {
  parseMochaArgs,
  RunnerMocha,
  RunnerNodeTest,
} from "../discovery/discovery.ts";
import type { ContainerResult } from "../docker/driver.ts";
import { clean, isAbs } from "../gocompat/path.ts";
import { trimSpace } from "../gocompat/strings.ts";
import { type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import { goString } from "../gocompat/utf8.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import { quote } from "../resultset/quote.ts";
import {
  type Applicability,
  Applicable,
  ConfidenceConfirmed,
  type Finding,
  KindDefect,
  type Limitation,
  NotApplicable,
  SeverityError,
  StatusCompleted,
  StatusUnsupported,
  Unknown,
} from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import { newRedactor, type Redactor } from "../redact/redact.ts";
import {
  redactedOneLine,
  redactedShortQuotes,
  redactedTail,
} from "./cut_redacted.ts";
import { failedToRun } from "./helper_result.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { packageInstallID, workMount, workPath } from "./package_install.ts";
import { afterEndLimit } from "./read_after_end.ts";
import { shownPath, shownWord } from "./shown_text.ts";
import { invalidServices, unresolvedServices } from "./services.ts";
import {
  type EventLimits,
  EventReader,
  type SuiteEvents,
} from "./test_events.ts";
import { dryRunLimitation, eventLimitations } from "./test_visibility.ts";
import {
  firstErrorLine,
  locate,
  projectFrames,
  relativeStack,
  runnerName,
} from "./test_report.ts";
import { suiteCount } from "./test_suites.ts";
import { sharedSuite } from "./tests_coverage.ts";
import {
  finishSuite,
  launchSuite,
  nativeEnvPrefix,
  overrideLimitations,
} from "./tests_existing_suite.ts";
import {
  nodeTestCommand,
  nodeTestReporterPath,
  planNodeTestArgs,
  runNodeTest,
} from "./tests_existing_nodetest.ts";
import { markTooLarge, outputCut } from "./tool_output.ts";
import { appendAll } from "../gocompat/append.ts";

export const testsExistingID = "tests.existing";

/**
 * mochaReporterScript is js/mocha-reporter.js, as it is in the repository.
 */
export const mochaReporterScript = readFileSync(
  new URL("js/mocha-reporter.js", import.meta.url),
);

// Where things are in the test container. The events volume is separate
// from the Working copy, so that what the reporter recorded can be read
// after the container is gone, however the run ended.
export const reporterPath = "/jspf/mocha-reporter.js";
export const eventsMount = "/jspf-out";
export const eventsFile = eventsMount + "/events.jsonl";

/** runnable says whether the Check will start a container in the Context. */
export function runnable(c: Context): boolean {
  return (
    c.package !== null &&
    c.node !== null &&
    unsupportedTests(c.package) === null
  );
}

/**
 * testsExisting runs the project's own test suite the way the project runs
 * it, in a container of the package's Context on the Run's internal
 * network, from the package folder of the Working copy, after
 * package.install finished.
 *
 * Mocha runs from the package's own installed copy, with the project's
 * arguments, plus our reporter and --no-bail. The reporter's event file
 * becomes test cases, Findings and the package's test counts (see
 * suiteResults). Failed tests, failed hooks, files that fail to load and a
 * missing runner are Gate Findings. Every override of the project's command
 * is listed as a Limitation.
 *
 * The Working copy is mounted writable, because tests that write into their
 * own project folder are common and must not fail for that. Whatever they
 * leave behind stays in the Run's volume.
 */
export const testsExisting: Check = {
  applicability(_p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "tests.existing runs the tests of a package, and this is the project Context",
      ];
    }
    if (c.package.tests === null) {
      return [
        NotApplicable,
        "the package has no test script and no Mocha config file",
      ];
    }
    return testRunApplicability(c.package);
  },

  unsupported: testsUnsupported,

  /**
   * prerequisites: the dependencies have to be installed first. A package
   * whose tests cannot run has nothing to install for.
   */
  prerequisites(c) {
    return runnable(c) ? [packageInstallID] : [];
  },

  usesWorkingCopy() {
    return true;
  },

  /** usesServices: a suite that runs gets the project's test Services. */
  usesServices(c) {
    return runnable(c);
  },

  /** images tells the engine which image run will use. */
  images(c) {
    return runnable(c) && c.node !== null ? [c.node.image] : [];
  },

  /** run of tests.existing is the suite's result, whoever performed the run. */
  async run(signal, input) {
    const r = { ...(await sharedSuite(signal, input)) };
    r.coverage = null;
    r.parts = [];
    return r;
  },
};

register(testsExistingID, testsExisting);

/** mochaVersionUnknown is why the Applicability of a Mocha package is unknown. */
export const mochaVersionUnknown =
  "the Mocha version is known only after the dependencies are installed";

/**
 * testRunApplicability is the Applicability of the Checks that read the test
 * run of a package whose tests exist: unsupported tests are known now, and
 * Mocha's version, which decides how its reporter is used, is known only from
 * the installed dependencies (spec: Applicability that depends on installed
 * dependencies is unknown). The Check runs either way.
 */
export function testRunApplicability(pkg: Package): [Applicability, string] {
  if (unsupportedTests(pkg) !== null) {
    return [Applicable, ""];
  }
  for (const s of pkg.tests?.suites ?? []) {
    if (s.runner === RunnerMocha) {
      return [Unknown, mochaVersionUnknown];
    }
  }
  return [Applicable, ""];
}

/**
 * unsupportedTests says why the package's tests cannot be run in this
 * release, or returns null when they can.
 */
export function unsupportedTests(pkg: Package): Unsupported | null {
  if (pkg.tests === null) {
    return {
      code: "no_tests",
      reason: "the package has no test script and no Mocha config file",
    };
  }
  if (pkg.tests.unsupported !== null) {
    return pkg.tests.unsupported;
  }
  for (const s of pkg.tests.suites) {
    if (s.runner !== RunnerMocha && s.runner !== RunnerNodeTest) {
      return {
        code: "test_runner_not_implemented",
        reason: `tests run by ${s.runner} are not supported yet`,
      };
    }
  }
  return pkg.installUnsupported;
}

/**
 * shownUnsupportedTests is unsupportedTests with the reason made fit for the
 * Report: the reason is redacted, then each quoted text of the project in it is
 * shortened (redactedShortQuotes). Discovery keeps such a text whole, so a
 * reason that goes into a Result, a Limitation or list-checks passes through
 * here and not straight from unsupportedTests.
 */
export function shownUnsupportedTests(
  pkg: Package,
  redactor: Redactor,
): Unsupported | null {
  const u = unsupportedTests(pkg);
  return u === null
    ? null
    : { code: u.code, reason: redactedShortQuotes(redactor, u.reason) };
}

/**
 * testsUnsupported is why the Checks that read the test run of a package
 * cannot examine it, as their `unsupported` method: the tests are refused
 * (see unsupportedTests). list-checks is its only reader, and it has no
 * secrets to redact.
 */
export function testsUnsupported(_p: Project, c: Context): Unsupported | null {
  return c.package === null
    ? null
    : shownUnsupportedTests(c.package, newRedactor());
}

/**
 * runSuite performs the run of one suite of the package, the one the Input
 * is bound to (see forSuite). It is called once per suite, Context and Run
 * (see sharedSuite), through runTestSuite.
 */
export async function runSuite(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const pkg = input.context.package;
  const u = pkg === null ? null : shownUnsupportedTests(pkg, input.redactor);
  if (pkg === null || u !== null) {
    return {
      status: StatusUnsupported,
      reasonCode: u?.code ?? "no_tests",
      reason: u?.reason ?? "",
    };
  }
  const blocked = unresolvedServices(input);
  if (blocked !== null) {
    return blocked;
  }
  const invalid = invalidServices(input);
  if (invalid !== null) {
    return invalid;
  }
  const tc = input.suite();
  const node = input.context.node;
  if (tc === null || node === null) {
    return failedToRun(
      { status: StatusUnsupported },
      new Error("the package has no suite and no Node image to run it in"),
    );
  }
  if (tc.runner === RunnerNodeTest) {
    return runNodeTest(signal, input);
  }
  const res: Result = { status: StatusCompleted };
  const suffix = input.suiteSuffix();

  let install: MochaInstall;
  try {
    install = await probeMocha(signal, input, node.image, suffix);
  } catch (err) {
    return failedToRun(res, err);
  }
  if (install.cut !== undefined) {
    return markTooLarge(
      res,
      testsExistingID,
      input.context.id,
      "Mocha",
      "mocha-probe",
      install.cut,
      "node_modules/mocha/package.json",
    );
  }
  if (install.missing !== "") {
    res.status = StatusCompleted;
    res.findings = [runnerMissingFinding(input, install.missing)];
    return res;
  }
  if (!supportedMochaVersion(install.version)) {
    res.status = StatusUnsupported;
    res.reasonCode = "test_runner_version_unsupported";
    res.reason = `Mocha ${shownWord(install.version, "version")} is installed, and js-prueffactory supports Mocha 9 to 12`;
    return res;
  }

  const plan = planMochaArgs(
    tc.args,
    reporterPath,
    mochaKnowsDryRun(install.version),
  );
  const launched = await launchSuite(signal, input, res, {
    cmd: mochaCommand(pkg, install.bin, plan),
    native: nativeBase(tc, plan),
    overrides: commandOverrides(input, tc, plan),
    reporterPath,
    reporter: mochaReporterScript,
    eventLimitations: (ev) => eventLimitations(input, ev, plan.dryRun),
  });
  if (launched.done !== null) {
    return launched.done;
  }
  const { c, ev } = launched;

  res.tool = { name: "mocha", version: install.version, exit_code: c.exitCode };
  finishSuite(input, res, ev, c, {
    noEvents:
      "Mocha exited without running any test or writing any event; the project's arguments may make it print and stop, as --help does",
    notStarted: () => {
      const [f, lim] = loadFailure(input, c);
      return [[f], [lim]];
    },
    aborted: () => abortFinding(input, c),
  });
  return res;
}

/** MochaInstall is what the installed Mocha says about itself. */
interface MochaInstall {
  /** missing is non-empty when Mocha is not installed, and says how that shows. */
  missing: string;
  version: string;
  /** bin is the path of the executable below node_modules/mocha. */
  bin: string;
  /** cut is the call when the manifest was larger than the Docker wrapper keeps. */
  cut?: ContainerResult;
}

const mochaManifestSchema: Schema = {
  kind: "struct",
  type: 'struct { Version string "json:\\"version\\""; Bin json.RawMessage "json:\\"bin\\"" }',
  fields: [
    { name: "version", schema: { kind: "string" } },
    { name: "bin", schema: { kind: "raw" } },
  ],
};

/** probeMocha reads the installed Mocha's manifest from the Working copy. */
async function probeMocha(
  signal: AbortSignal,
  input: Input,
  image: string,
  suffix: string,
): Promise<MochaInstall> {
  const pkg = input.context.package;
  const drv = input.docker;
  if (pkg === null || drv === null) {
    throw new Error("there is no Docker driver");
  }
  const file = workPath(pkg) + "/node_modules/mocha/package.json";
  const c = await drv.runContainer(signal, {
    name: "mochaprobe-" + suffix,
    image,
    cmd: ["cat", file],
    network: input.network,
    mounts: [{ volume: input.workVolume, path: workMount, readOnly: true }],
  });
  if (c.exitCode !== 0) {
    return {
      missing: "node_modules/mocha does not exist after the install",
      version: "",
      bin: "",
    };
  }
  if (outputCut(c)) {
    // A manifest cut at the limit would read as a file that is no manifest.
    return { missing: "", version: "", bin: "", cut: c };
  }
  let m: { version: string; bin: Uint8Array | null };
  try {
    m = unmarshal(c.stdout, mochaManifestSchema) as typeof m;
  } catch {
    m = { version: "", bin: null };
  }
  if (m.version === "") {
    return {
      missing: "node_modules/mocha/package.json is not a package manifest",
      version: "",
      bin: "",
    };
  }
  return { missing: "", version: m.version, bin: mochaBin(m.bin) };
}

/**
 * mochaBin is the executable of the Mocha package, from its `bin` field. It
 * never leaves the package folder.
 */
export function mochaBin(raw: Uint8Array | null): string {
  const fallback = "bin/mocha.js";
  const decode = (schema: Schema): unknown => {
    try {
      return unmarshal(raw ?? new Uint8Array(0), schema);
    } catch {
      return undefined;
    }
  };
  let s = decode({ kind: "string" });
  if (typeof s !== "string" || s === "") {
    const m = decode({
      kind: "map",
      type: "map[string]string",
      elem: { kind: "string" },
    });
    s = m instanceof Map ? (m as Map<string, string>).get("mocha") : undefined;
    if (typeof s !== "string" || s === "") {
      return fallback;
    }
  }
  const bin = clean(s.startsWith("./") ? s.slice(2) : s);
  if (isAbs(bin) || bin === ".." || bin.startsWith("../")) {
    return fallback;
  }
  return bin;
}

/** mochaDefaultBin is the executable of Mocha 9 to 12 below node_modules/mocha, when its manifest names none. */
const mochaDefaultBin = "bin/mocha.js";

/**
 * mochaCommand is the command of a Mocha suite's container: Node runs the
 * executable that the installed Mocha's `bin` names, in the package's folder of
 * the Working copy.
 */
function mochaCommand(pkg: Package, bin: string, plan: MochaPlan): string[] {
  return ["node", workPath(pkg) + "/node_modules/mocha/" + bin, ...plan.args];
}

/**
 * suiteCommand is the command that the Run starts in the container of a suite
 * of the package (before c8 is put around it), as far as Discovery knows it:
 * `list-checks` shows it. A Mocha suite runs the executable that the installed
 * Mocha names in its `bin`; before the install that is Mocha's own default
 * (`bin/mocha.js`), which the Mocha 9 to 12 of the supported range name. A
 * runner this release does not run has no command (null).
 */
export function suiteCommand(pkg: Package, tc: Suite): string[] | null {
  if (tc.runner === RunnerNodeTest) {
    return nodeTestCommand(planNodeTestArgs(tc.args, nodeTestReporterPath));
  }
  if (tc.runner === RunnerMocha) {
    return mochaCommand(
      pkg,
      mochaDefaultBin,
      planMochaArgs(tc.args, reporterPath),
    );
  }
  return null;
}

/** supportedMochaVersion says whether the installed Mocha is one of 9 to 12. */
export function supportedMochaVersion(v: string): boolean {
  const dot = v.indexOf(".");
  const major = dot < 0 ? v : v.slice(0, dot);
  if (!/^[+-]?[0-9]+$/.test(major)) {
    return false;
  }
  const n = Number(major);
  return n >= 9 && n <= 12;
}

/** MochaPlan is how the project's Mocha arguments turn into a run. */
export interface MochaPlan {
  /**
   * args are the arguments of the run: the project's, without its reporter
   * and bail options, plus ours.
   */
  args: string[];
  /**
   * nativeOptions are the project's options for re-running one test: its
   * own, without its test files and without the ones we replaced.
   */
  nativeOptions: string[];
  /** overrides lists the project's arguments that were removed. */
  overrides: string[];
  /**
   * dryRun is true when the project's command line sets Mocha's dry-run,
   * which is removed from the command. It has no entry in overrides: the
   * Limitation for it is the fixed text of dryRunLimitation, which a
   * dry-run of a config file shares.
   */
  dryRun: boolean;
}

/** dryRunOptions are the spellings of Mocha's dry-run option that a run removes. */
const dryRunOptions = new Set(["dry-run", "dryRun", "no-dry-run"]);

/**
 * mochaKnowsDryRun says whether the installed Mocha has the dry-run option,
 * which Mocha has had since 9.0.0. A version without a major number is taken
 * to know it: an unsupported Mocha is not run at all.
 */
export function mochaKnowsDryRun(v: string): boolean {
  const dot = v.indexOf(".");
  const major = dot < 0 ? v : v.slice(0, dot);
  return !/^[0-9]+$/.test(major) || Number(major) >= 9;
}

const replacedOptions = new Set([
  "reporter",
  "R",
  "reporter-option",
  "reporter-options",
  "O",
  "bail",
  "b",
]);

/**
 * filterOptions are the Mocha options that choose which tests run. The
 * command that re-runs one test (nativeBase) leaves them out: Mocha refuses
 * --grep next to the --fgrep that the command adds, and --invert would turn
 * the tool's filter around.
 */
const filterOptions = new Set(["grep", "g", "fgrep", "f", "invert", "i"]);

/**
 * planMochaArgs keeps the project's arguments, takes out the ones that would
 * replace our reporter or hide results (its reporter and options, and bail),
 * and adds our reporter and --no-bail. A dry-run option, which reports every
 * test as passed without running it, is taken out too, and --no-dry-run is
 * added last when the Mocha knows the option (knowsDryRun, which every
 * supported Mocha does), so that it also beats a dry-run of a config file. A
 * reporter option from a config file can beat the command line in Mocha 10,
 * which is why the reporter learns its output path from the environment and
 * not from a reporter option.
 */
export function planMochaArgs(
  args: readonly string[],
  reporter: string,
  knowsDryRun = true,
): MochaPlan {
  const p: MochaPlan = {
    args: [],
    nativeOptions: [],
    overrides: [],
    dryRun: false,
  };
  for (const a of parseMochaArgs(args)) {
    if (dryRunOptions.has(a.name)) {
      // --no-dry-run and --dry-run=false ask for the real run already.
      if (a.name !== "no-dry-run" && a.value !== "false") {
        p.dryRun = true;
      }
      continue;
    }
    if (replacedOptions.has(a.name)) {
      p.overrides.push(a.words.join(" "));
      continue;
    }
    appendAll(p.args, a.words);
    if (!a.file && !filterOptions.has(a.name)) {
      appendAll(p.nativeOptions, a.words);
    }
  }
  p.args.push("--reporter", reporter, "--no-bail");
  if (knowsDryRun) {
    p.args.push("--no-dry-run");
  }
  return p;
}

/**
 * nativeBase is the start of the command that re-runs one test with the
 * project's own tools: its environment variables, the runner and its
 * options, except the ones that filter tests (filterOptions), which the
 * command of one test replaces with its own.
 */
export function nativeBase(tc: Suite, plan: MochaPlan): string[] {
  return [...nativeEnvPrefix(tc), "npx", "mocha", ...plan.nativeOptions];
}

/**
 * commandOverrides lists every way the run differs from the project's own
 * command, so nobody mistakes the Report for a run of `npm test`.
 */
function commandOverrides(
  input: Input,
  tc: Suite,
  plan: MochaPlan,
): Limitation[] {
  const out = overrideLimitations(
    input,
    tc,
    "Mocha runs with js-prueffactory's own reporter, which records every test, and with --no-bail, so that one failure does not hide the rest. `exit` stays as the project configured it.",
    (arg) =>
      `The project's argument ${arg} is not passed on, because the reporter and bail settings are ours.`,
    plan.overrides,
  );
  if (plan.dryRun) {
    // After the general note and the arguments, before a dropped wrapper.
    out.splice(1 + plan.overrides.length, 0, dryRunLimitation(input));
  }
  return out;
}

/**
 * readEvents reads the reporter's event file from its volume, as a stream
 * copied out of a container that never runs, so that its size is bounded by
 * the event file limits and not by what captured output can hold. It does
 * not depend on the Check's own signal, because it is needed most after a
 * timeout or a cancellation. It has a minute, and less once the Run is over
 * (see afterEndLimit): 10 seconds after an interrupt, 20 after the end of the
 * Budget, so that the Report is written inside the reserve. A file that is
 * not there, or a copy that did not work, gives events with no line.
 */
export async function readEvents(
  input: Input,
  image: string,
  volume: string,
  suffix: string,
  limits: Partial<EventLimits> = {},
): Promise<SuiteEvents> {
  const reader = new EventReader(limits);
  const drv = input.docker;
  if (drv === null) {
    return reader.finish(null);
  }
  const r = afterEndLimit(
    input,
    input.limits.readEventsMs,
    input.limits.readEventsAfterInterruptMs,
    input.limits.readEventsAfterBudgetMs,
  );
  let size: number | null = null;
  try {
    size = await drv.streamVolumeFile(
      r.signal,
      { name: "events-" + suffix, image, volume, path: eventsFile },
      (bytes) => reader.write(bytes),
    );
  } catch {
    // What was read stays; a copy that did not start gives no events.
  } finally {
    r.cancel();
  }
  return reader.finish(size);
}

// --- Findings of a suite that did not get going ---

function runnerMissingFinding(input: Input, why: string): Finding {
  const rule = ruleRunnerNotInstalled;
  const manifest = input.manifestPath();
  const tc = input.suite();
  let where = "the test script";
  if (tc !== null && tc.origin !== "scripts.test") {
    where = "the " + shownPath(tc.origin) + " file";
  }
  return newFinding({
    check_id: testsExistingID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(testsExistingID, rule, manifest, "mocha"),
    kind: KindDefect,
    severity: SeverityError,
    confidence: ConfidenceConfirmed,
    gate: true,
    title: "test runner not installed",
    message: `${capitalize(where)} runs Mocha, but ${why}. Add mocha to the dependencies or devDependencies of ${shownPath(manifest)} and update the lockfile.`,
    locations: [input.location("primary", manifest, 0, 0)],
    reproduction: input.reproduction(testsExistingID),
    limitations: [],
  });
}

/**
 * capitalize upper-cases the first byte of s as Go's
 * strings.ToUpper(s[:1]) + s[1:] does for the ASCII texts it gets.
 */
export function capitalize(s: string): string {
  if (s === "") {
    return s;
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** outputText is what a finished container printed, for Evidence. */
export function outputText(input: Input, c: ContainerResult): string {
  return relativeStack(
    redactedTail(
      input.redactor,
      trimSpace(goString(c.stderr) + "\n" + goString(c.stdout)),
      6000,
    ),
  );
}

/** containerText is the container's stderr and stdout, as Go joins them. */
export function containerText(c: ContainerResult): string {
  return goString(c.stderr) + "\n" + goString(c.stdout);
}

/**
 * loadFailure is the Gate Finding of a run that stopped before any test
 * ran. The usual cause is a test file that throws while it loads.
 */
export function loadFailure(
  input: Input,
  c: ContainerResult,
): [Finding, Limitation] {
  const text = containerText(c);
  let rule = ruleTestFileLoadFailed;
  let title = "A test file fails to load";
  let what =
    "Mocha stopped before it ran any test, and the usual cause is a test file that throws while it loads, such as a syntax error, a missing module or failing top-level code.";
  if (text.includes("No test files found")) {
    rule = "no-test-files-found";
    title = "Mocha finds no test files";
    what =
      "Mocha stopped because no file matches the test files the project's command names.";
  }
  const f = stopFinding(
    input,
    rule,
    title,
    `${what} Its exit code was ${String(c.exitCode)}.`,
    c,
    text,
  );
  let message =
    "Mocha stopped before it reported any test, so the tests of the files that did not load are not counted.";
  const s = input.suite();
  if (s !== null && suiteCount(input.context.package) > 1) {
    message = `In the suite ${quote(s.origin)}, Mocha stopped before it reported any test, so the tests of the files that did not load are not counted.`;
  }
  return [
    f,
    {
      reason_code: "tests_not_counted",
      message,
      check_id: testsExistingID,
      path: null,
    },
  ];
}

/**
 * abortFinding is the Gate Finding of a run that recorded some results and
 * then stopped without finishing, for example because a test called
 * process.exit().
 */
function abortFinding(input: Input, c: ContainerResult): Finding {
  return stopFinding(
    input,
    "test-run-aborted",
    "The test process stops before the suite is finished",
    `The test process exited with code ${String(c.exitCode)} before Mocha finished. The tests not yet run are reported as never run.`,
    c,
    containerText(c),
  );
}

export function stopFinding(
  input: Input,
  rule: string,
  title: string,
  message: string,
  c: ContainerResult,
  text: string,
): Finding {
  const manifest = input.manifestPath();
  const at = locate(projectFrames(input, text), manifest);
  return newFinding({
    check_id: testsExistingID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(
      testsExistingID,
      rule,
      at.path,
      firstErrorLine(text),
    ),
    kind: KindDefect,
    severity: SeverityError,
    confidence: ConfidenceConfirmed,
    gate: true,
    title,
    message:
      message +
      " " +
      redactedOneLine(input.redactor, firstErrorLine(text), 300),
    locations: [input.location("primary", at.path, at.line, at.col)],
    evidence: [
      untrusted("tool_output", outputText(input, c), runnerName(input)),
    ],
    reproduction: input.reproduction(testsExistingID),
    limitations: [],
  });
}
