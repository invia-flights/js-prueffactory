// Time limits of the Check executions, the reserve for the Report and the
// number of executions that run at once (Go: budget.go).
import { type Duration, millisecond } from "../gocompat/time.ts";
import { defaultLimits, type Limits } from "../limits/limits.ts";
import {
  type ExecStatus,
  StatusBudgetExhausted,
  StatusCancelled,
  StatusTimedOut,
} from "../resultset/types.ts";
import { ContainerMemoryMB } from "../toolset/toolset.ts";

// The time limits of one Check execution. Each is bounded by what is left of
// the Budget. The values are in internal/limits/limits.ts, which is also the
// table a test can shorten.
export const installTimeout: Duration = ms(defaultLimits.installMs);
/** testSuiteTimeout is the limit of one test suite run (Go: checks.SuiteRunTimeout). */
export const testSuiteTimeout: Duration = ms(defaultLimits.suiteRunMs);
export const checkTimeout: Duration = ms(defaultLimits.checkMs);
/**
 * repeatRunsTimeout is the limit of a Check that runs suites several times,
 * such as tests.flaky. Each of its runs has testSuiteTimeout, which the Check
 * applies itself; the execution as a whole has only the Budget.
 */
export const repeatRunsTimeout: Duration = ms(defaultLimits.repeatRunsMs);
/**
 * registryTimeout is the limit of the registry-data step, which the first of
 * deps.deprecated and deps.outdated of a package runs for both.
 */
export const registryTimeout: Duration = ms(defaultLimits.registryMs);

/** reserve is the end of the Budget kept for writing the Report. */
export const reserve: Duration = ms(defaultLimits.reserveMs);

/** maxParallel is the most Check executions that run at once. */
export const maxParallel = 4;

/** containerMemoryBytes is the memory one project or tool container may use. */
export const containerMemoryBytes = ContainerMemoryMB * 1024 * 1024;

function ms(n: number): Duration {
  return BigInt(n) * millisecond;
}

type LimitKind = "install" | "suite" | "repeat" | "registry" | "check";

function kindOf(checkID: string): LimitKind {
  switch (checkID) {
    case "package.install":
      return "install";
    case "tests.existing":
    case "tests.coverage":
    case "runtime.warnings":
      // runtime.warnings may be the one that starts the suite both read.
      return "suite";
    case "tests.flaky":
    case "runtime.unhandled-rejections":
      return "repeat";
    case "deps.deprecated":
    case "deps.outdated":
      return "registry";
  }
  return "check";
}

/**
 * timeLimit is the time limit of one execution of a Check, from the table of
 * limits of the Run. suites is how many Suites the package of the execution
 * runs: every Suite run has the limit of a Suite run of its own (see
 * runSuites), so an execution that runs the Suites of a package once, as
 * tests.existing does, has the sum of their limits. It is bounded by the
 * Budget like every limit.
 */
export function timeLimit(
  checkID: string,
  limits: Readonly<Limits> = defaultLimits,
  suites = 1,
): Duration {
  switch (kindOf(checkID)) {
    case "install":
      return ms(limits.installMs);
    case "suite":
      return ms(limits.suiteRunMs) * BigInt(Math.max(1, suites));
    case "repeat":
      return ms(limits.repeatRunsMs);
    case "registry":
      return ms(limits.registryMs);
    case "check":
      return ms(limits.checkMs);
  }
}

/**
 * isTestSuite says whether a Check runs the project's tests. Test suites take
 * the longest, so they start first.
 */
export function isTestSuite(checkID: string): boolean {
  const kind = kindOf(checkID);
  return kind === "suite" || kind === "repeat";
}

/** Parallelism is how many Check executions run at once, and why. */
export interface Parallelism {
  /** checks is the number: the smallest of the three rules, at least one. */
  readonly checks: number;
  /** byCPUs is the rule of the CPUs alone: half of them, at most four. */
  readonly byCPUs: number;
  /** memoryLowered says that the memory rule gave less than the CPU rule. */
  readonly memoryLowered: boolean;
  /** lowMemory says that the daemon has less memory than one container may use. */
  readonly lowMemory: boolean;
}

/**
 * parallelism is how many Check executions run at once: the smallest of half
 * the Docker daemon's CPUs (integer division), the daemon's memory divided by
 * the memory of one container (rounded down) and four, and at least one. A
 * daemon that reports no memory (0) is judged by its CPUs alone.
 */
export function parallelism(
  daemonCPUs: number,
  daemonMemoryBytes: number,
): Parallelism {
  const byCPUs = Math.max(1, Math.min(maxParallel, Math.trunc(daemonCPUs / 2)));
  const known = daemonMemoryBytes > 0;
  const byMemory = known
    ? Math.trunc(daemonMemoryBytes / containerMemoryBytes)
    : byCPUs;
  const checks = Math.max(1, Math.min(byCPUs, byMemory));
  return {
    checks,
    byCPUs,
    memoryLowered: checks < byCPUs,
    lowMemory: known && daemonMemoryBytes < containerMemoryBytes,
  };
}

/**
 * reserveStart is when running executions are cancelled: the Budget minus
 * the reserve for writing the Report, on the monotonic clock. start is the
 * Run's start on that clock (performance.now()).
 */
export function reserveStart(
  start: number,
  budget: Duration,
  limits: Readonly<Limits> = defaultLimits,
): number {
  return start + Number((budget - ms(limits.reserveMs)) / 1_000_000n);
}

/**
 * elapsedMs is the whole milliseconds since a reading of the monotonic clock
 * (performance.now()); never below 0, whatever the wall clock did.
 */
export function elapsedMs(since: number): number {
  return Math.max(0, Math.round(performance.now() - since));
}

/**
 * endReason says why an execution that did not complete ended, from the
 * three signals it ran under: the Run (cancelled by the user), the Budget
 * (ends when the reserve starts) and the execution's own time limit. It
 * returns null when none of them ended, so the Check's own status stands.
 */
export function endReason(
  run: AbortSignal,
  budget: AbortSignal,
  own: AbortSignal,
): ExecStatus | null {
  if (run.aborted) {
    return StatusCancelled;
  }
  if (budget.aborted) {
    return StatusBudgetExhausted;
  }
  if (own.aborted) {
    return StatusTimedOut;
  }
  return null;
}
