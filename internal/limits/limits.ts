// The table of limits: every limit that a fast test needs to shorten (a time
// in milliseconds, or the size of the Snapshot in bytes), in one place. Production code never passes a table, so every Run uses
// defaultLimits. A test hands main a partial table as its last parameter and
// reaches `timed_out`, a Budget that ends or a lock that stays held in milliseconds.
// No environment variable and no flag changes a limit.

import { type Duration, millisecond } from "../gocompat/time.ts";

/** Limits are the time limits of a Run, in milliseconds. */
export interface Limits {
  /** installMs is the limit of one package.install execution. */
  installMs: number;
  /**
   * suiteRunMs is the limit of one Suite run, a repeat run included. An
   * execution that runs the Suites of a package once, such as tests.existing,
   * has this limit for each of its Suites.
   */
  suiteRunMs: number;
  /** checkMs is the limit of any other Check execution. */
  checkMs: number;
  /**
   * generatorMs is the limit of one generator script of schema.drift, inside
   * checkMs for all of them together. A script still running at it is stopped
   * and named in the Limitation generator_not_finished.
   */
  generatorMs: number;
  /**
   * repeatRunsMs is the limit of an execution that runs a Suite several times,
   * such as tests.flaky. Each of its runs has suiteRunMs; the execution as a
   * whole has only the Budget.
   */
  repeatRunsMs: number;
  /** registryMs is the limit of the registry-data step of deps.deprecated and deps.outdated. */
  registryMs: number;
  /** preflightCallMs is the limit of each docker call of the Docker setup check (preflight) at the start of a Run. */
  preflightCallMs: number;
  /** sweepMs is the limit of the whole sweep of leftovers of dead Runs at the start of a Run. */
  sweepMs: number;
  /** oldToolsetCleanupMs is the limit of the removal of toolset volumes of other versions at the start of a Run. */
  oldToolsetCleanupMs: number;
  /** reserveMs is the end of the Budget kept for writing the Report. */
  reserveMs: number;
  /** minimumWorkMs is the work time that the smallest Budget has beyond the reserve. */
  minimumWorkMs: number;
  /** readEventsMs is the limit of the reading of a Suite's event file while the Run goes on normally. */
  readEventsMs: number;
  /**
   * readEventsAfterInterruptMs is the limit of that reading once the Run was
   * interrupted: counted from the interrupt, or from the start of the reading
   * when the interrupt came before it.
   */
  readEventsAfterInterruptMs: number;
  /**
   * readEventsAfterBudgetMs is the limit of that reading once the Budget has
   * ended (the reserve started), counted the same way.
   */
  readEventsAfterBudgetMs: number;
  /** readResultFileMs is the limit of the copy of ESLint's result file out of the tool's folder (lint.existing). */
  readResultFileMs: number;
  /**
   * reporterQuietMs is how long a test reporter waits before it ends the
   * run itself. The Mocha reporter ends a process that is still alive that
   * long after its end event (so that Node writes its coverage data); the
   * node:test reporter writes its end event when no event came for that
   * long, with every announced test finished and a test file's process
   * alive. The Run writes it into the settings file of the reporters in the
   * test container (the reporters read nothing from the environment for it).
   */
  reporterQuietMs: number;
  /**
   * exitGraceMs is how long a test process gets to exit after its reporter
   * wrote the end marker, before the host stops its container: the backstop
   * for a process that blocks its own exit, 10 seconds after
   * reporterQuietMs in a Run. This is the one place that states the link.
   */
  exitGraceMs: number;
  /** hardStopGraceMs is how long a Run stopped by a second interrupt waits for its work before it cleans up a last time. */
  hardStopGraceMs: number;
  /** cleanupLockWaitMs is how long the cleanup at the start of a Run waits for the lock. */
  cleanupLockWaitMs: number;
  /** daemonLockPollMs is how often a waiter tries a lock container of the Docker daemon again. */
  daemonLockPollMs: number;
  /**
   * toolsetStepMs is the limit of the step that takes the toolset lock: how
   * long a Run waits for it, and how long after it took the lock its deadline
   * lies. The install under it has 15 minutes.
   */
  toolsetStepMs: number;
  /**
   * cacheStepMs is the limit of the step that takes the lock of the advisory
   * database volume or of the Kubernetes schema volume: how long a Run waits
   * for it, and how long after it took the lock its deadline lies. The
   * download under it has 15 minutes.
   */
  cacheStepMs: number;
  /** serviceReadyMs is how long a test Service has to pass its family's probe. */
  serviceReadyMs: number;
  /** servicePollMs is how often the probe of a test Service runs. */
  servicePollMs: number;
  /** pullRetryFirstMs is the wait after the first failed attempt to pull an image. */
  pullRetryFirstMs: number;
  /** pullRetrySecondMs is the wait after the second failed attempt to pull an image. */
  pullRetrySecondMs: number;
  /** snapshotMaxBytes is the most that a Run copies of the Original, node_modules and .git not counted. */
  snapshotMaxBytes: number;
}

const minute = 60_000;

/** defaultLimits are the limits of every real Run. */
export const defaultLimits: Readonly<Limits> = Object.freeze({
  installMs: 15 * minute,
  suiteRunMs: 30 * minute,
  checkMs: 10 * minute,
  generatorMs: 2 * minute,
  repeatRunsMs: 24 * 60 * minute,
  registryMs: 5 * minute,
  preflightCallMs: 30_000,
  sweepMs: 2 * minute,
  oldToolsetCleanupMs: minute,
  reserveMs: minute,
  minimumWorkMs: minute,
  readEventsMs: minute,
  readEventsAfterInterruptMs: 10_000,
  readEventsAfterBudgetMs: 20_000,
  readResultFileMs: minute,
  reporterQuietMs: 30_000,
  exitGraceMs: 40_000,
  hardStopGraceMs: 10_000,
  cleanupLockWaitMs: 5_000,
  daemonLockPollMs: 2_000,
  toolsetStepMs: 20 * minute,
  cacheStepMs: 20 * minute,
  serviceReadyMs: minute,
  servicePollMs: 250,
  pullRetryFirstMs: 2_000,
  pullRetrySecondMs: 10_000,
  snapshotMaxBytes: 4 * 1024 ** 3,
});

/**
 * suiteRunLimit is the time limit of one Suite run, a repeat run included, as
 * a Duration. It is the one place that turns suiteRunMs into a Duration: the
 * engine (the limit of an execution), runSuites (each run of a Suite) and the
 * repeat runs all read it here.
 */
export function suiteRunLimit(limits: Readonly<Limits>): Duration {
  return BigInt(limits.suiteRunMs) * millisecond;
}

/**
 * limitsOf is the table a Run uses: the defaults with the given limits laid
 * over them. A name that is not a limit of its own (`toString` is not one) and
 * a value that is not a positive whole number of milliseconds is a mistake of
 * the test that passes it, so it throws: a fraction would break the
 * conversion to the Duration of the engine in the middle of a Run.
 */
export function limitsOf(overrides?: Partial<Limits>): Readonly<Limits> {
  if (overrides === undefined) {
    return defaultLimits;
  }
  // Tests pass `never` where they mean to break the table.
  const given: unknown = overrides;
  if (typeof given !== "object" || given === null) {
    throw new Error(
      `a table of limits is an object of limits, got ${String(given)}`,
    );
  }
  const out: Limits = { ...defaultLimits };
  for (const name of Object.keys(overrides)) {
    if (!Object.hasOwn(defaultLimits, name)) {
      throw new Error(`unknown limit ${name}`);
    }
    const value = overrides[name as keyof Limits];
    if (value === undefined) {
      continue;
    }
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(
        `limit ${name} must be a positive whole number of ${name.endsWith("Bytes") ? "bytes" : "milliseconds"}, got ${String(value)}`,
      );
    }
    out[name as keyof Limits] = value;
  }
  return Object.freeze(out);
}
