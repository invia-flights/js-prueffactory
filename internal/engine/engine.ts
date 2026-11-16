// Package engine performs a Run: it takes the Snapshot, discovers the
// project, plans the Check executions, prepares Docker, runs the Checks,
// proves the Original is unchanged, cleans up and writes the Report.
//
// The work is split over files by phase, as in Go: source.ts (Snapshot and
// the final re-hash), plan.ts (Selection and the list of executions),
// docker.ts (Preparation phase), schedule.ts and pool.ts (running the
// executions), assemble.ts (building the result set), redaction.ts.
//
// Go's three contexts are AbortSignals here (gocompat/context.ts): the Run's
// signal ends on the first interrupt, the Budget's at the start of the
// reserve, an execution's at its time limit. Why an execution ended is read
// from which of them ended (budget.ts endReason).
import { rmSync } from "node:fs";

import "../checks/all.ts";
import type { Measured } from "../benchmark/score.ts";
import { catalog } from "../checks/catalog.ts";
import { applicabilityWarning } from "../checks/placement.ts";
import { resolve, type Selection } from "../checks/selection.ts";
import { Shared } from "../checks/shared.ts";
import { releaseTargetIndex } from "../checks/target_index.ts";
import { scanTargets } from "../checks/target_scan.ts";
import { discoverAsync, type Project } from "../discovery/discovery.ts";
import type { Driver, Info } from "../docker/driver.ts";
import { withCancel, done } from "../gocompat/context.ts";
import type { Duration } from "../gocompat/time.ts";
import type { Reader } from "../gitstate/gitstate.ts";
import { defaultLimits, type Limits } from "../limits/limits.ts";
import type { Logger } from "../progress/progress.ts";
import { EnvRegistry } from "../redact/envregistry.ts";
import { newRedactor, type Redactor } from "../redact/redact.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import {
  incompleteByLimitation,
  noPackageFound,
  nothingExamined,
} from "../resultset/run_limitations.ts";
import type {
  FileHash,
  GitState,
  Limitation,
  Set as ResultSet,
} from "../resultset/types.ts";
import type { Snapshot } from "../snapshot/snapshot.ts";
import { type Formats, InvalidReportError, write } from "../writer/writer.ts";
import { assemble, finishReport } from "./assemble.ts";
import { recordFileHashes } from "./inventory.ts";
import type { ExecResult } from "./execution.ts";
import { plan, type Planned } from "./plan.ts";
import {
  collectEnvFileSecrets,
  collectNpmrcSecrets,
  registerDockerEnvironment,
  collectServiceSecrets,
  explainInvalid,
  type SecretScan,
} from "./redaction.ts";
import { executeAll } from "./schedule.ts";
import {
  ErrInterruptedBeforeTheRun,
  takeSnapshot,
  verifyOriginal,
} from "./source.ts";

export { ErrInterruptedBeforeTheRun } from "./source.ts";
export { ErrInterruptedDuringRedaction } from "./redaction.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { hold } from "../lastresort/lastresort.ts";

/** Config is everything a Run needs. The front end validates it first. */
export interface Config {
  /** command is "test" or "benchmark". */
  command: string;
  /** original is the absolute, symlink-resolved project folder. */
  original: string;
  /** reportDir is the absolute folder the Report goes into. */
  reportDir: string;
  /** excludeFromSnapshot is an explicit report folder inside the Original, or "". */
  excludeFromSnapshot: string;
  formats: Formats;
  runID: string;
  /** start is when the Run began, as wall-clock time (the Report's started_at). */
  start: Date;
  /**
   * startMono is the same moment on the monotonic clock (performance.now()).
   * Durations and the Budget are measured from it, so a step of the wall clock
   * during the Run changes neither.
   */
  startMono: number;
  budget: Duration;
  /** budgetSource is "default", "fast_default", "flag" or "ci_job_timeout". */
  budgetSource: string;
  /** selection says which Checks are selected; null means every implemented Check. */
  selection: Selection | null;
  /** tempDir holds the host-side copy of the Snapshot for the length of the Run. */
  tempDir: string;
  /** docker creates resources owned by this Run; dockerInfo is the daemon's answer to the preflight. */
  docker: Driver | null;
  dockerInfo: Info | null;
  /** git reads the git state of the Original; a Reader without exe stands for a host without git. */
  git: Reader;
  log: Logger;
  /**
   * hardStop, when it ends, is the second interrupt: the Run skips the
   * Report, cleans up at once and throws ErrAborted. May be null.
   */
  hardStop: AbortSignal | null;
  /**
   * limits is the table of time limits of the Run. Production code leaves it
   * out, which gives defaultLimits; a test shortens what it needs.
   */
  limits?: Readonly<Limits>;
}

/** ErrAborted is thrown when hardStop ended. No Report was written. */
export const ErrAborted = new Error(
  "the Run was stopped by a second interrupt; no Report was written",
);

/** Result is the outcome of a Run that produced a Report. */
export interface Result {
  exitCode: number;
  reportDir: string;
}

/** AdvisoryDB is what the Preparation phase made of the advisory database. */
export interface AdvisoryDB {
  volume: string;
  date: Date | null;
  warning: string;
  /** err is why the database is not available, when it is not. */
  err: string;
  /** errCode is the reason code of the Checks that need the database when err is set. */
  errCode: ReasonCode;
}

/** RunState holds the state of one Run (Go: the run struct). */
export class RunState {
  readonly cfg: Config;
  readonly log: Logger;

  snap: Snapshot | null = null;
  /** git is null without .git or when it cannot be read. */
  git: GitState | null = null;
  tmpDir = "";
  snapLimits: Limitation[] = [];
  /** changed are the paths of the Original that changed during the Run. */
  changed: string[] = [];
  /** unverified says that the final re-hash itself failed. */
  unverified = false;

  proj: Project | null = null;
  planned: Planned[] = [];
  /** shared holds results that Checks of the Run share. */
  shared = new Shared();
  /** selection is the Selection the Run resolved. */
  selection: Selection | null = null;

  // Docker state of the Execution phase.
  volume = "";
  network = "";
  dockerReady = false;
  /**
   * pullFailures are the images the Preparation phase could not pull, by
   * reference, with the daemon's last line. An execution that needs one of
   * them ends image_pull_failed.
   */
  readonly pullFailures = new Map<string, string>();
  /** workVolume holds the Working copy, when a Check uses it. */
  workVolume = "";
  /** isolation is the answer of the network isolation probe, or "" while it has not run. */
  isolation = "";

  /** finished remembers how executions ended, for those that wait for them. */
  readonly finished = new Map<Planned, ExecResult>();

  /** The toolset volume with the pinned npm tools, or the reason it is not available. */
  toolsetVolume = "";
  toolsetErr = "";
  toolsetErrCode: ReasonCode = "toolset_unavailable";
  advisory: AdvisoryDB = {
    volume: "",
    date: null,
    warning: "",
    err: "",
    errCode: "advisory_database_unavailable",
  };
  /** The volume with the Kubernetes schemas, or the reason it is not available. */
  kubernetesSchemas: {
    volume: string;
    err: string;
    errCode: ReasonCode;
  } = { volume: "", err: "", errCode: "kubernetes_schemas_unavailable" };

  results: ExecResult[] = [];
  /**
   * redactor holds the secret values found in the Run, in memory only. scan
   * records how the secret scan went, prerequisites the Checks that ran
   * without being selected.
   */
  readonly redactor: Redactor = newRedactor();
  scan: SecretScan = {
    seen: false,
    status: "not_started",
    reason: "",
    unread: 0,
  };
  /** env registers the values of env files and Service environments, and knows which variables stayed readable. */
  readonly env: EnvRegistry = new EnvRegistry(this.redactor);
  /** envFilesNotRead counts the env files over the size cap, beyond the file cap or unreadable. */
  envFilesNotRead = 0;
  /** npmrcNotFullyRead counts the .npmrc files longer than the cap, read only up to it. */
  npmrcNotFullyRead = 0;
  prerequisites: string[] = [];
  /**
   * measured is what the Checks measured, read from the assembled result set
   * before redaction ran (benchmark command only). finishReport hands it to
   * the scorer.
   */
  measured: Measured | null = null;
  /** fileHashes are the Inventory's file hashes, which the Run itself writes. */
  fileHashes: FileHash[] = [];
  /** limitations collects Run-level Limitations next to those of Checks. */
  limitations: Limitation[] = [];
  cancelled = false;

  #cleaned = false;
  #warnedTmpDir = false;
  #aborted = false;
  // #removing is the removal in progress: one at a time.
  #removing: Promise<void> = Promise.resolve();

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.log = cfg.log;
    // From here on a progress line passes the redaction of the Report.
    this.log.redactWith(this.redactText);
  }

  /** limits is the table of time limits of the Run. */
  get limits(): Readonly<Limits> {
    return this.cfg.limits ?? defaultLimits;
  }

  /** abort records the hard stop, after which no Report is written. */
  abort(): void {
    this.#aborted = true;
  }

  get aborted(): boolean {
    return this.#aborted;
  }

  /** finish remembers how an execution ended, for the executions that wait for it. */
  finish(p: Planned, res: ExecResult): void {
    this.finished.set(p, res);
  }

  finishedResult(p: Planned): ExecResult | undefined {
    return this.finished.get(p);
  }

  /**
   * redactText is what Checks use to remove the Run's known secrets from a
   * text before it is cut or reshaped.
   */
  readonly redactText = (s: string): string => this.redactor.string(s)[0];

  /**
   * cleanup removes every Docker resource of the Run and the host-side copy.
   * Only the first call does anything.
   */
  async cleanup(): Promise<void> {
    if (this.#cleaned) {
      return;
    }
    this.#cleaned = true;
    await this.cleanupNow();
  }

  /**
   * cleanupNow does the removal whether or not cleanup ran before. Removing
   * what is already gone is harmless, which makes it the tool of the hard
   * stop.
   */
  cleanupNow(): Promise<void> {
    const next = this.#removing.then(async () => {
      if (this.cfg.docker !== null) {
        try {
          await this.cfg.docker.removeRunResources();
        } catch (err) {
          this.log.print(
            `warning: could not remove every Docker resource of this Run: ${errorMessage(err)}`,
          );
        }
      }
      // The Snapshot copy lives inside tmpDir.
      if (this.tmpDir !== "") {
        try {
          rmSync(this.tmpDir, { recursive: true, force: true });
        } catch (err) {
          // The copy of the project, its .env included, is still on disk.
          if (!this.#warnedTmpDir) {
            this.#warnedTmpDir = true;
            this.log.print(
              `warning: could not remove the temporary folder ${this.tmpDir}: ${errorMessage(err)}`,
            );
          }
        }
      }
    });
    this.#removing = next;
    return next;
  }
}

/**
 * run performs the Run. signal ends on the first interrupt: the Run stops
 * its Checks, cleans up and still writes a Report marked as cancelled. A
 * thrown error means no valid Report was written and the caller exits with
 * 3; ErrAborted means a second interrupt stopped the Run.
 */
export async function run(signal: AbortSignal, cfg: Config): Promise<Result> {
  const r = new RunState(cfg);
  // An internal error that ends the process from outside this Run (an
  // uncaught exception) removes the Run's resources and its Snapshot copy.
  const unhold = hold({ cleanup: () => r.cleanupNow() });
  try {
    return await runWithState(r, signal);
  } finally {
    unhold();
  }
}

async function runWithState(r: RunState, signal: AbortSignal): Promise<Result> {
  const cfg = r.cfg;
  const hardStop = cfg.hardStop;
  if (hardStop === null) {
    return perform(r, signal);
  }
  const w = withCancel(signal);
  type Outcome = { res: Result } | { err: unknown };
  const performing: Promise<Outcome> = perform(r, w.signal).then(
    (res) => ({ res }),
    (err: unknown) => ({ err }),
  );
  try {
    const first = await Promise.race([
      performing,
      done(hardStop).then(() => null),
    ]);
    if (first !== null) {
      if ("err" in first) {
        throw first.err;
      }
      return first.res;
    }
    r.log.print("second interrupt: skipping the Report and cleaning up");
    r.abort();
    w.cancel();
    await r.cleanupNow();
    // The Run's own work may still create or hold something until it sees
    // the cancellation, so wait for it briefly and clean up once more.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      performing,
      new Promise((resolve) => {
        timer = setTimeout(resolve, r.limits.hardStopGraceMs);
      }),
    ]);
    clearTimeout(timer);
    await r.cleanupNow();
    throw ErrAborted;
  } finally {
    w.cancel();
  }
}

/** perform is the Run itself, without the hard-stop watch. */
async function perform(r: RunState, signal: AbortSignal): Promise<Result> {
  const cfg = r.cfg;
  r.log.print(`run ${cfg.runID} started on ${cfg.original}`);
  // The docker CLI echoes its proxy variables in error messages, and they can
  // carry credentials: known before the first Check, like the other secrets.
  registerDockerEnvironment(r);

  // Whatever happens below, nothing of this Run stays behind. cleanup runs
  // once, and the normal path calls it before the Report is written.
  try {
    const snap = await takeSnapshot(r, signal);
    const proj = await discoverBeforeTheRun(snap.dir, signal, r);
    // Known before any container runs, so that Checks can redact what a
    // Service logs before they put it in a reason.
    collectServiceSecrets(r, proj);
    await collectEnvFileSecrets(r, signal);
    collectNpmrcSecrets(r);
    r.log.print(
      `discovered ${String(proj.packages.length)} package(s) and ${String(proj.files.length)} file(s)`,
    );

    const sel = cfg.selection ?? resolve(catalog(), [], []);
    r.selection = sel;
    r.planned = plan(proj, sel);
    for (const p of r.planned) {
      if (p.failure !== null) {
        r.log.print(applicabilityWarning(p.entry.id, p.context.id, p.failure));
      }
    }
    r.shared = new Shared();
    await executeAll(r, signal);
    await recordFileHashes(r, signal, snap.dir, proj);
    await verifyOriginal(r, snap, signal);
    await r.cleanup();

    const set = await assemble(r, signal, snap, proj, sel);
    finishReport(r, set);
    sayRunLimitations(r, set);
    writeReport(r, set);
    r.log.print(`report written to ${cfg.reportDir}`);
    return { exitCode: set.run.exit_code, reportDir: cfg.reportDir };
  } finally {
    await r.cleanup();
    // The target index lives for the length of the Run.
    if (r.proj !== null) {
      releaseTargetIndex(r.proj);
    }
  }
}

/**
 * sayRunLimitations prints the result line of a Run that examined nothing or
 * no package: the Report says it and the exit code is 2, and a user who reads
 * only the end of stderr must not take the Run for a pass.
 */
function sayRunLimitations(r: RunState, set: ResultSet): void {
  if (!incompleteByLimitation(set)) {
    return;
  }
  for (const code of [nothingExamined, noPackageFound]) {
    const l = set.limitations.find((x) => x.reason_code === code);
    if (l !== undefined) {
      r.log.print(
        `result: the Run is incomplete, exit code ${String(set.run.exit_code)}. ${l.message}`,
      );
    }
  }
}

/**
 * discoverBeforeTheRun is Discovery and the scan of the target files, which
 * give the event loop a turn at least every 50 ms. An interrupt that ends them
 * is an interrupt before the Run started, as one during the Snapshot copy:
 * no Report is written. The Project is kept in r.proj as soon as it exists, so
 * that the end of the Run releases its target index also when the scan was
 * interrupted.
 */
async function discoverBeforeTheRun(
  dir: string,
  signal: AbortSignal,
  r: RunState,
): Promise<Project> {
  try {
    const proj = await discoverAsync(dir, signal);
    r.proj = proj;
    await scanTargets(proj, signal);
    return proj;
  } catch (err) {
    if (signal.aborted) {
      throw ErrInterruptedBeforeTheRun;
    }
    throw err;
  }
}

/** writeReport writes the Report unless the Run was hard-stopped. */
function writeReport(r: RunState, set: ResultSet): void {
  if (r.aborted) {
    throw ErrAborted;
  }
  try {
    write(r.cfg.reportDir, set, r.cfg.formats);
  } catch (err) {
    if (err instanceof InvalidReportError) {
      explainInvalid(r, err);
    }
    throw err;
  }
}
