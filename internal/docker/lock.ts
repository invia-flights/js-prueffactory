// A lock between Runs on one Docker daemon. The shared cache volumes belong to
// the daemon, so the lock that protects them lives there too: a container that
// is created and never started, with a fixed name. Creating a container whose
// name is taken fails atomically in the daemon, and that failure is the
// exclusion. Two Runs with different host folders, or on different machines
// that use one daemon, see the same lock.
//
// The labels of the lock container name its holder: host, process, run ID, the
// time the lock was taken and a deadline, which is the time limit of the step
// that takes it. They carry the owner labels of every resource of a Run, so the
// sweep of a later Run finds a lock that a dead Run left like any other
// leftover, and the Run's own cleanup removes it too.
//
// A waiter tries again every pollMs until its own step limit ends. It removes a
// lock whose holder is abandoned (see abandoned in sweep.ts: the holder's
// process is known to be dead, or its deadline has passed and the process is
// not known to be alive) and then tries to create the lock itself.
import {
  contextError,
  LabelDeadline,
  LabelHost,
  LabelLock,
  LabelLockTaken,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
  lastLine,
  trimSpace,
} from "./common.ts";
import { shownWord } from "../checks/shown_text.ts";
import { type Driver, rfc3339 } from "./driver.ts";
import { type ProcessView, realProcesses } from "./procid.ts";
import { abandoned, goneAlready } from "./sweep.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { atoiOrZero } from "../gocompat/strconv.ts";

/** LockOptions say which lock to take and how long to wait for it. */
export interface LockOptions {
  /** name is the name of the lock container, for example jspf-lock-toolset-<version>. */
  readonly name: string;
  /** image is the image the lock container is made from. It is never started, but it must exist locally. */
  readonly image: string;
  /**
   * stepMs is the time limit of the step that takes the lock: the holder's
   * deadline is that long after it took the lock, and a waiter gives up that
   * long after it began to wait.
   */
  readonly stepMs: number;
  /** pollMs is how long a waiter pauses before it tries again. */
  readonly pollMs: number;
  /** processes is the view of this machine's processes; the default is the real one, looked at anew for every attempt. */
  readonly processes?: ProcessView;
  /** warn receives the warning of a lock that could not be removed. */
  readonly warn?: (line: string) => void;
}

/** LockHolder is what the labels of a lock container say about whoever holds it. */
export interface LockHolder {
  readonly id: string;
  readonly runID: string;
  readonly host: string;
  readonly pid: number;
  readonly deadline: string;
  readonly start: string;
  readonly namespace: string;
  /** taken is the time the holder took the lock, as it labelled it; empty for a container that is not a lock of ours. */
  readonly taken: string;
}

/**
 * LockBusyError is what a waiter throws when its step limit ends and the lock
 * is still held. It names the lock and what is known of the holder.
 */
export class LockBusyError extends Error {
  readonly lock: string;
  readonly holder: LockHolder | undefined;
  constructor(lock: string, holder: LockHolder | undefined, waitedMs: number) {
    const who =
      holder === undefined
        ? "by a holder that could not be identified"
        : `by Run ${shownWord(holder.runID, "run ID")} on host ${shownWord(holder.host, "host name")}, taken at ${shownWord(holder.taken, "time")}`;
    super(
      `the lock ${lock} is held ${who}, and it was still held after waiting ${String(Math.round(waitedMs / 1000))}s`,
    );
    this.name = "LockBusyError";
    this.lock = lock;
    this.holder = holder;
  }
}

/** HeldLock is a lock container this Run created. */
export class HeldLock {
  readonly name: string;
  readonly #d: Driver;
  readonly #id: string;
  readonly #warn: (line: string) => void;

  constructor(
    d: Driver,
    name: string,
    id: string,
    warn: (line: string) => void,
  ) {
    this.#d = d;
    this.name = name;
    this.#id = id;
    this.#warn = warn;
  }

  /**
   * release removes the lock container. It ignores the signal of the Run, so
   * that an interrupted Run gives its lock up too, and has a limit of 30
   * seconds. It removes the container it created, by ID, and never one that a
   * waiter created after it took this one over. A removal that fails warns
   * with the command that removes the lock, and never throws.
   */
  async release(): Promise<void> {
    try {
      await this.#d.output(AbortSignal.timeout(30_000), [
        "rm",
        "--force",
        this.#id === "" ? this.name : this.#id,
      ]);
    } catch (err) {
      if (goneAlready(err)) {
        return;
      }
      // Only words of the tool: the daemon's answer may carry project text.
      this.#warn(
        `warning: cannot remove the lock ${this.name}; remove it with: docker rm --force ${this.name}`,
      );
    }
  }
}

/**
 * takeLock waits for the lock and returns it when this Run holds it. It throws
 * a LockBusyError when the step limit ends first, the context error of the
 * signal when the Run ends, and an Error with its own cause for every other
 * failure, such as a `docker create` that fails for a reason other than the
 * taken name.
 */
export async function takeLock(
  d: Driver,
  signal: AbortSignal,
  opts: LockOptions,
): Promise<HeldLock> {
  const warn = opts.warn ?? ((): void => undefined);
  const began = Date.now();
  const until = began + opts.stepMs;
  let seen: LockHolder | undefined;
  for (;;) {
    const id = await create(d, signal, opts);
    if (id !== undefined) {
      return new HeldLock(d, opts.name, id, warn);
    }
    seen = await holderOf(d, signal, opts.name);
    if (seen !== undefined && isAbandoned(d, seen, opts)) {
      await removeLeftover(d, signal, opts.name, seen);
      continue;
    }
    const left = until - Date.now();
    if (left <= 0) {
      throw new LockBusyError(opts.name, seen, Date.now() - began);
    }
    if (await pause(signal, Math.min(opts.pollMs, left))) {
      throw contextError(signal);
    }
  }
}

/**
 * takeLockFor is takeLock for a step of the Preparation phase: a
 * LockBusyError stays what it is, because the Checks that need the volume end
 * `cache_lock_busy` for it, and every other failure is an Error that starts
 * with the name of the step's lock ("toolset lock", "advisory database lock")
 * and has the failure as its cause.
 */
export async function takeLockFor(
  what: string,
  d: Driver,
  signal: AbortSignal,
  opts: LockOptions,
): Promise<HeldLock> {
  try {
    return await takeLock(d, signal, opts);
  } catch (err) {
    if (err instanceof LockBusyError) {
      throw err;
    }
    throw new Error(`${what}: ${errorMessage(err)}`, { cause: err });
  }
}

/**
 * create makes the lock container and returns its ID, or undefined when the
 * name is taken. Every other failure is an error with its own text.
 */
async function create(
  d: Driver,
  signal: AbortSignal,
  opts: LockOptions,
): Promise<string | undefined> {
  const now = new Date();
  const args = [
    "create",
    "--name",
    opts.name,
    "--pull",
    "never",
    "--network",
    "none",
    ...d.labels(new Date(now.getTime() + opts.stepMs)),
    "--label",
    `${LabelLock}=${opts.name}`,
    "--label",
    `${LabelLockTaken}=${rfc3339(now)}`,
    opts.image,
    "true",
  ];
  const out: Buffer[] = [];
  const errb: Buffer[] = [];
  let code: number;
  try {
    code = await d.run(signal, args, {
      stdout: (p) => out.push(p),
      stderr: (p) => errb.push(p),
    });
  } catch (err) {
    if (signal.aborted) {
      throw contextError(signal);
    }
    throw new Error(
      `cannot create the lock container ${opts.name}: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  if (code === 0) {
    return trimSpace(Buffer.concat(out).toString());
  }
  if (signal.aborted) {
    throw contextError(signal);
  }
  const msg = Buffer.concat(errb).toString();
  if (msg.includes("is already in use")) {
    return undefined;
  }
  throw new Error(
    `cannot create the lock container ${opts.name}: docker create failed (exit ${String(code)}): ${lastLine(msg)}`,
  );
}

/** holderOf reads the labels of the lock container, or undefined when there is none or its labels cannot be read. */
async function holderOf(
  d: Driver,
  signal: AbortSignal,
  name: string,
): Promise<LockHolder | undefined> {
  const label = (key: string): string => `{{.Label "${key}"}}`;
  let out: Buffer;
  try {
    out = await d.output(signal, [
      "ps",
      "--all",
      "--filter",
      `label=${LabelLock}=${name}`,
      "--format",
      [
        "{{.ID}}",
        label(LabelRunID),
        label(LabelHost),
        label(LabelPID),
        label(LabelDeadline),
        label(LabelPIDStart),
        label(LabelPIDNamespace),
        label(LabelLockTaken),
      ].join("|"),
    ]);
  } catch (err) {
    if (signal.aborted) {
      throw contextError(signal);
    }
    throw new Error(
      `cannot look at the lock container ${name}: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  for (const line of out.toString().split("\n")) {
    const parts = trimSpace(line).split("|");
    const [id, runID, host, pid, deadline, start, namespace, taken] = parts;
    if (
      parts.length === 8 &&
      id !== undefined &&
      id !== "" &&
      runID !== undefined &&
      host !== undefined &&
      pid !== undefined &&
      deadline !== undefined &&
      start !== undefined &&
      namespace !== undefined &&
      taken !== undefined
    ) {
      return {
        id,
        runID,
        host,
        pid: atoiOrZero(pid),
        deadline,
        start,
        namespace,
        taken,
      };
    }
  }
  return undefined;
}

/**
 * isAbandoned applies the rule of the sweep to the holder of a lock. A lock
 * that this very Run left is abandoned too: a Run takes its locks one after
 * the other, so one it finds is a leftover of a removal that failed.
 */
function isAbandoned(
  d: Driver,
  holder: LockHolder,
  opts: LockOptions,
): boolean {
  return (
    holder.runID === d.scope.runID ||
    abandoned(
      {
        host: holder.host,
        pid: holder.pid,
        deadline: holder.deadline,
        start: holder.start,
        namespace: holder.namespace,
      },
      new Date(),
      d.scope.host,
      opts.processes ?? realProcesses(),
    )
  );
}

/**
 * removeLeftover removes the container the waiter looked at, by its ID. Two
 * waiters may find the same abandoned lock; the one that is late finds the ID
 * gone and never removes the lock that the first one has taken over meanwhile.
 */
async function removeLeftover(
  d: Driver,
  signal: AbortSignal,
  name: string,
  holder: LockHolder,
): Promise<void> {
  try {
    await d.output(signal, ["rm", "--force", holder.id]);
  } catch (err) {
    if (signal.aborted) {
      throw contextError(signal);
    }
    if (!goneAlready(err)) {
      throw new Error(
        `cannot remove the abandoned lock ${name}: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
}

/** pause waits for ms, or until the signal ends, and says whether it ended. */
function pause(signal: AbortSignal, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true);
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve(signal.aborted);
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
