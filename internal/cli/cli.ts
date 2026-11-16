// Package cli is the command front end and test seam A: one in-process entry
// point that takes the arguments, an environment lookup, stdout, stderr and a
// cancellation signal, and returns the exit code. cmd/js-prueffactory/main.ts
// only wires the real process into it.
import { hostname } from "node:os";
import type { Writable } from "node:stream";

import type { Selection } from "../checks/selection.ts";
import { base } from "../gocompat/path.ts";
import type { Driver } from "../docker/driver.ts";
import { ownProcessStart, processNamespace } from "../docker/procid.ts";
import { sweepTempFolders as sweepTemp } from "../docker/tempfolders.ts";
import {
  ErrAborted,
  ErrInterruptedBeforeTheRun,
  ErrInterruptedDuringRedaction,
  run as runEngine,
} from "../engine/engine.ts";
import { producer } from "../engine/assemble.ts";
import { tempDir } from "../gocompat/filepath.ts";
import { quote } from "../gocompat/fmt.ts";
import { isDeadline, withTimeout } from "../gocompat/context.ts";
import {
  type Duration,
  durationString,
  millisecond,
  milliseconds,
  minute,
} from "../gocompat/time.ts";
import { fromEnv } from "../gitstate/gitstate.ts";
import { limitsOf, type Limits } from "../limits/limits.ts";
import { hold } from "../lastresort/lastresort.ts";
import { Logger } from "../progress/progress.ts";
import {
  ExitInternalError,
  ExitInterrupted,
  ExitOK,
} from "../resultset/exitcode.ts";
import { newRunID, randomSuffix } from "../runid/runid.ts";
import { defaultNodeImageRef } from "../toolset/node.ts";
import { cleanOtherVersions } from "../toolvolume/toolvolume.ts";
import { resolveBudget } from "./budget.ts";
import {
  failureExit,
  internalErrorExit,
  isExpectedFailure,
} from "./internal_error.ts";
import { checkNodeVersion } from "./node_guard.js";
import {
  hardStop,
  interruptedBeforeTheRun,
  interruptedDuringRedaction,
} from "./interrupt.ts";
import { ErrHelp, type Formats, type Options, parse } from "./options.ts";
import {
  type OutputPlan,
  requireTempOutside,
  resolveOriginal,
  resolveOutput,
} from "./paths.ts";
import { ReportFolderClaim } from "./reportfolder.ts";
import { type DockerSetup, preflightDocker } from "./preflight.ts";
import { runListChecks } from "./selection.ts";
import { usageError } from "./usage.ts";
import { versionLine } from "./version.ts";
import { errorMessage } from "../gocompat/errors.ts";

const usage = `usage:
  js-prueffactory test <path> [--format json|markdown|json,markdown] [--output-dir <dir>]
                              [--budget <duration>] [--fast]
                              [--only <checks>] [--exclude <checks>]
  js-prueffactory benchmark <path> [the same flags as test]
  js-prueffactory list-checks <path> [--format markdown|json] [--fast] [--only <checks>] [--exclude <checks>]
  js-prueffactory version
  js-prueffactory help

help, --help and -h print this text and exit with 0.
version and --version print one line, the name, the version and the commit
of the build (source for a build run from the sources), and exit with 0.

Checks the JavaScript project in <path> without modifying it and writes
report.json and report.md into a new report folder. The folder is printed as
the only line on stdout; progress goes to stderr. benchmark runs the same Checks
and adds a 0 to 100 score, labelled uncalibrated, and a Verdict; the Verdict
never changes the exit code.

--only and --exclude take comma-separated Check IDs or families (the part of an
ID before the first dot) and may repeat. list-checks shows the Catalog and what
applies to <path> without Docker and without writing files.

flags, the commands that take them and their defaults:
  --only <checks>: all; default: every Check
  --exclude <checks>: all; default: none
  --budget <duration>: test, benchmark; default: 2h, 30m with --fast
  --fast: all; default: off
  --output-dir <dir>: test, benchmark; default: \${XDG_STATE_HOME:-~/.local/state}/js-prueffactory/runs/<run-id>/
  --format <list>: test, benchmark; default: both (json,markdown)
  --format <name>: list-checks; default: markdown

--fast: Lowers the default Budget to 30 minutes and skips the Checks that
list-checks marks as skipped by --fast. This build implements none of them:
list-checks marks only planned Checks. An explicit --budget always wins.

--format on list-checks takes markdown or json, never a list, and prints the
result to stdout.

exit codes: 0 all selected applicable Checks completed, no Gate fired;
1 a Gate fired; 2 no Gate fired but a Check did not complete; 3 usage error,
Docker unreachable or internal error; 130 interrupted.
`;
// main runs js-prueffactory and returns the exit code. args do not include
// the program name. getenv returns "" for an unset name, like Go's os.Getenv.
// nodeVersion is the running Node's version; tests pass another one. limits
// is a table of time limits that replaces the defaults one by one; only tests
// pass it, the entry script and the environment never shorten a limit. A bad
// table is a mistake of the test: the returned Promise rejects with it, and
// main itself never throws.
export function main(
  args: readonly string[],
  getenv: (name: string) => string,
  stdout: Writable,
  stderr: Writable,
  signal: AbortSignal,
  nodeVersion: string = process.versions.node,
  limits?: Partial<Limits>,
): Promise<number> {
  // The guard of bin/js-prueffactory.js, which has already run in production.
  const refused = checkNodeVersion(nodeVersion, stderr);
  if (refused !== 0) {
    return Promise.resolve(refused);
  }

  let table: Readonly<Limits>;
  try {
    table = limitsOf(limits);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }

  // An error that nothing below handled ends the command here: a usage error
  // as one line, any other as an internal error. Both exit with 3.
  return dispatch(args, getenv, stdout, stderr, signal, table).catch(
    (err: unknown) => failureExit(err, stderr),
  );
}

async function dispatch(
  args: readonly string[],
  getenv: (name: string) => string,
  stdout: Writable,
  stderr: Writable,
  signal: AbortSignal,
  table: Readonly<Limits>,
): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined) {
    stderr.write("js-prueffactory: no command given\n" + usage);
    return ExitInternalError;
  }
  switch (command) {
    case "-h":
    case "--help":
    case "help":
      stdout.write(usage);
      return ExitOK;
    case "version":
    case "--version":
      return runVersion(rest, stdout);
    case "test":
    case "benchmark":
      // benchmark runs exactly the Checks test runs, with the same flags and
      // the same exit codes, and adds the score to the Report.
      return runTest(command, rest, getenv, stdout, stderr, signal, table);
    case "list-checks":
      return runListChecksCommand(command, rest, stdout, stderr, signal);
    default:
      stderr.write(
        `js-prueffactory: unknown command ${quote(command)}\n${usage}`,
      );
      return ExitInternalError;
  }
}

// runVersion prints the build line. It takes no argument and needs neither
// Docker nor a project path.
function runVersion(args: readonly string[], stdout: Writable): number {
  const [extra] = args;
  if (extra !== undefined) {
    throw usageError(`version takes no argument, got ${quote(extra)}`);
  }
  stdout.write(versionLine(producer()));
  return ExitOK;
}

// parseOrExit parses the arguments, or writes the usage text (for -h) and
// gives the exit code. Any other error goes to the caller: main ends the
// command on it.
function parseOrExit(
  command: string,
  args: readonly string[],
  stdout: Writable,
): Options | number {
  try {
    return parse(command, args);
  } catch (err) {
    if (err === ErrHelp) {
      stdout.write(usage);
      return ExitOK;
    }
    throw err;
  }
}

async function runTest(
  command: string,
  args: readonly string[],
  getenv: (name: string) => string,
  stdout: Writable,
  stderr: Writable,
  signal: AbortSignal,
  limits: Readonly<Limits>,
): Promise<number> {
  const opts = parseOrExit(command, args, stdout);
  if (typeof opts === "number") {
    return opts;
  }

  const log = new Logger(stderr);
  const start = new Date();
  const startMono = performance.now();
  const budget = resolveBudget(
    opts.budgetFlag,
    opts.fast,
    getenv,
    (msg) => {
      log.print(msg);
    },
    limits,
    start,
  );
  log.print(`budget ${durationString(budget.budget)} (${budget.source})`);
  const original = resolveOriginal(opts.path);
  const id = newRunID(start, base(original), randomSuffix);
  const out: OutputPlan = resolveOutput(
    opts.outputDir,
    original,
    id,
    getenv,
    (message) => {
      log.print(message);
    },
  );
  const tmp = getenv("TMPDIR") || tempDir();
  requireTempOutside(original, tmp);
  // The report folder exists and is ours before any Docker work: a folder
  // that cannot be written fails now, not after the last Check.
  const claim = ReportFolderClaim.claim(out.dir, {
    runID: id,
    host: hostname(),
    pid: process.pid,
    start,
  });

  const warn = (message: string): void => {
    log.print(message);
  };
  // An internal error that no Run of this function catches (an uncaught
  // exception somewhere else) removes the claim too.
  const unhold = hold({
    cleanup: () => {
      claim.release(warn);
    },
  });
  try {
    // A signal that ended before the Run began: no Docker call, no folder left.
    if (signal.aborted) {
      return interruptedBeforeTheRun(stderr);
    }
    // From here on Docker is needed. Check it before any file is copied.
    const docker = await preflightDocker(
      getenv,
      signal,
      stderr,
      limits.preflightCallMs,
    );
    if (typeof docker === "number") {
      return docker;
    }
    return await startRun(
      {
        command,
        original,
        reportDir: out.dir,
        excludeFromSnapshot: out.excludeFromSnapshot,
        formats: opts.formats,
        selection: opts.selection,
        runID: id,
        start,
        startMono,
        budget: budget.budget,
        budgetSource: budget.source,
        docker,
        limits,
        tempDir: tmp,
      },
      { getenv, stdout, stderr, signal, log, claim },
    );
  } finally {
    // A Run that wrote no Report leaves no marker, and no folder it created.
    claim.release(warn);
    unhold();
  }
}

/** RunPlan is everything the command line settled before a Run starts. */
export interface RunPlan {
  command: string;
  original: string;
  reportDir: string;
  excludeFromSnapshot: string;
  formats: Formats;
  selection: Selection | null;
  runID: string;
  start: Date;
  /** startMono is `start` on the monotonic clock (performance.now()). */
  startMono: number;
  budget: Duration;
  budgetSource: string;
  docker: DockerSetup;
  limits: Readonly<Limits>;
  /** tempDir is where the Run's temporary folders go, outside the Original. */
  tempDir: string;
}

// The process around a Run: where its output goes and what ends it.
interface RunIO {
  getenv: (name: string) => string;
  stdout: Writable;
  stderr: Writable;
  signal: AbortSignal;
  log: Logger;
  /** claim is the Run's hold on the report folder. */
  claim: ReportFolderClaim;
}

/**
 * interrupted is the exit path of a Run that was cancelled before it had a
 * Report to write, or that was stopped by a second interrupt.
 */
function interrupted(stderr: Writable): number {
  stderr.write("js-prueffactory: interrupted\n");
  return ExitInterrupted;
}

// ms is a number of milliseconds as a Duration.
const ms = (n: number): Duration => BigInt(n) * millisecond;

// isAborted reads the flag through a call, so that TypeScript does not keep
// the value it had before an await.
const isAborted = (s: AbortSignal): boolean => s.aborted;

// startRun sweeps what dead Runs left in Docker, removes the toolset volumes
// of other toolset versions and runs the engine (Go: the rest of runTest).
async function startRun(plan: RunPlan, io: RunIO): Promise<number> {
  const host = hostname();
  // A cleanup call of the Run that fails is a warning on stderr.
  const scoped = plan.docker.base.withScope(
    {
      runID: plan.runID,
      host,
      pid: process.pid,
      pidStart: ownProcessStart(),
      pidNamespace: processNamespace(),
      deadline: new Date(
        plan.start.getTime() + milliseconds(plan.budget + 10n * minute),
      ),
    },
    (message) => {
      io.log.print(message);
    },
  );
  // An internal error that ends the process from outside this function
  // (an uncaught exception) removes the Run's resources too.
  const unhold = hold({
    cleanup: () => scoped.removeRunResources(),
    leftovers: () => scoped.leftoverLines(),
  });
  try {
    return await startScopedRun(plan, io, scoped, host);
  } catch (err) {
    return await internalErrorExit(err, io.stderr);
  } finally {
    // Whatever the Run's end was, the last lines of stderr list what its
    // cleanup could not remove and how to remove it. An internal error has
    // printed them already, and its cleanup held nothing back.
    const stillHeld = unhold();
    if (stillHeld) {
      for (const line of scoped.leftoverLines()) {
        io.log.print(line);
      }
    }
  }
}

async function startScopedRun(
  plan: RunPlan,
  io: RunIO,
  scoped: Driver,
  host: string,
): Promise<number> {
  const { getenv, stdout, stderr, signal, log, claim } = io;
  await sweepLeftovers(signal, scoped, host, log, plan.limits.sweepMs);
  await sweepTempFolders(
    signal,
    plan.tempDir,
    plan.runID,
    host,
    log,
    plan.limits.sweepMs,
  );
  if (signal.aborted) {
    return interruptedBeforeTheRun(stderr);
  }
  // Toolset volumes of other toolset versions go at the start of every Run,
  // within their own time limit: a daemon that hangs on a removal costs the
  // Run that time, not the Budget.
  const cleanup = withTimeout(signal, ms(plan.limits.oldToolsetCleanupMs));
  try {
    await cleanOtherVersions(cleanup.signal, {
      docker: scoped,
      image: defaultNodeImageRef(),
      limits: plan.limits,
      logf: (line) => {
        // A removal that the limit ended is one warning, below.
        if (!cleanup.signal.aborted) {
          log.print(line);
        }
      },
    });
    if (isDeadline(cleanup.signal) && !isAborted(signal)) {
      log.print(
        `warning: the removal of toolset volumes of other versions did not finish within ${durationString(ms(plan.limits.oldToolsetCleanupMs))}; going on`,
      );
    }
  } finally {
    cleanup.cancel();
  }
  if (isAborted(signal)) {
    return interruptedBeforeTheRun(stderr);
  }
  let res;
  try {
    res = await runEngine(signal, {
      command: plan.command,
      original: plan.original,
      reportDir: plan.reportDir,
      excludeFromSnapshot: plan.excludeFromSnapshot,
      formats: plan.formats,
      selection: plan.selection,
      runID: plan.runID,
      start: plan.start,
      startMono: plan.startMono,
      budget: plan.budget,
      budgetSource: plan.budgetSource,
      tempDir: plan.tempDir,
      git: fromEnv(getenv),
      docker: scoped,
      dockerInfo: plan.docker.info,
      log,
      hardStop: hardStop(signal),
      limits: plan.limits,
    });
  } catch (err) {
    if (err === ErrAborted) {
      return interrupted(stderr);
    }
    if (err === ErrInterruptedDuringRedaction) {
      return interruptedDuringRedaction(stderr);
    }
    if (err === ErrInterruptedBeforeTheRun) {
      return interruptedBeforeTheRun(stderr);
    }
    if (!isExpectedFailure(err)) {
      // A bug: startRun ends the process's work on it as an internal error.
      throw err;
    }
    stderr.write(`js-prueffactory: ${errorMessage(err)}\n`);
    return ExitInternalError;
  }
  // The Report is whole: the folder is no longer claimed.
  claim.complete((message) => {
    log.print(message);
  });
  stdout.write(res.reportDir + "\n");
  return res.exitCode;
}

/**
 * sweepLeftovers removes what dead Runs left in Docker. It never fails the
 * Run: a sweep that cannot finish only warns.
 */
async function sweepLeftovers(
  signal: AbortSignal,
  d: Driver,
  host: string,
  log: Logger,
  limitMs: number,
): Promise<void> {
  // The sweep has its own time limit in total. When it ends, the Run goes on.
  const limit = withTimeout(signal, ms(limitMs));
  let removed: readonly string[] = [];
  let error: unknown;
  try {
    const res = await d.sweepLeftovers(limit.signal, new Date(), host);
    removed = res.removed;
    error = res.error;
  } catch (err) {
    error = err;
  } finally {
    limit.cancel();
  }
  if (removed.length > 0) {
    log.print(
      `removed ${String(removed.length)} leftover Docker resource(s) of dead Runs`,
    );
  }
  if (isDeadline(limit.signal) && !signal.aborted) {
    log.print(
      `warning: the sweep of leftovers of dead Runs did not finish within ${durationString(ms(limitMs))}; going on`,
    );
    return;
  }
  if (error !== undefined && !signal.aborted) {
    log.print(
      `warning: could not sweep every leftover of dead Runs: ${errorMessage(error)}`,
    );
  }
}

/**
 * sweepTempFolders removes the temporary folders that dead Runs left. It never
 * fails the Run: a sweep that cannot finish only warns, and it has the same
 * time limit in total as the sweep of Docker (sweepMs).
 */
async function sweepTempFolders(
  signal: AbortSignal,
  tempDir: string,
  runID: string,
  host: string,
  log: Logger,
  limitMs: number,
): Promise<void> {
  const limit = withTimeout(signal, ms(limitMs));
  let removed: readonly string[] = [];
  let error: unknown;
  try {
    const res = await sweepTemp(tempDir, limit.signal, new Date(), host, runID);
    removed = res.removed;
    error = res.error;
  } catch (err) {
    error = err;
  } finally {
    limit.cancel();
  }
  if (removed.length > 0) {
    log.print(
      `removed ${String(removed.length)} leftover temporary folder(s) of dead Runs`,
    );
  }
  if (isDeadline(limit.signal) && !signal.aborted) {
    log.print(
      `warning: the sweep of temporary folders of dead Runs did not finish within ${durationString(ms(limitMs))}; going on`,
    );
    return;
  }
  if (error !== undefined && !signal.aborted) {
    log.print(
      `warning: could not sweep every temporary folder of dead Runs: ${errorMessage(error)}`,
    );
  }
}

// runListChecksCommand parses the arguments of list-checks and prints the
// listing.
async function runListChecksCommand(
  command: string,
  args: readonly string[],
  stdout: Writable,
  stderr: Writable,
  signal: AbortSignal,
): Promise<number> {
  const opts = parseOrExit(command, args, stdout);
  if (typeof opts === "number") {
    return opts;
  }
  return runListChecks(opts, stdout, stderr, signal);
}
