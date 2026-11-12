// Pace lets a loop over many items watch a signal and give the event loop a
// turn, so that an interrupt, the end of the Budget and the time limit of a
// Check get through while the loop works. The loops that need it differ in
// how often they pause and in the error they end with; those are parameters.

/** turnOfTheEventLoop waits for one turn of the event loop. */
export function turnOfTheEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** pause waits for ms, or until the signal ends, and says whether it ended. */
export function pause(signal: AbortSignal, ms: number): Promise<boolean> {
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

/** aborted reads signal.aborted anew (TypeScript keeps a narrowing across awaits). */
const aborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

/**
 * Pace is the pace of one loop. Call next() once per item: it throws the error
 * that `ended` makes as soon as the signal has ended, and after everyMs of work it
 * waits for one turn of the event loop and looks at the signal again.
 */
export class Pace {
  readonly #signal: AbortSignal | undefined;
  readonly #everyMs: number;
  readonly #ended: () => Error;
  #last = performance.now();

  /**
   * signal may be missing: nothing ends the loop then. everyMs is the work
   * between two turns. ended makes the error that a loop with an ended signal
   * throws.
   */
  constructor(
    signal: AbortSignal | undefined,
    everyMs: number,
    ended: () => Error,
  ) {
    this.#signal = signal;
    this.#everyMs = everyMs;
    this.#ended = ended;
  }

  /** stop throws when the signal has ended. */
  stop(): void {
    if (aborted(this.#signal)) {
      throw this.#ended();
    }
  }

  /** next is the call of a loop, once per item; force gives the turn at once. */
  async next(force = false): Promise<void> {
    this.stop();
    if (!force && performance.now() - this.#last < this.#everyMs) {
      return;
    }
    await turnOfTheEventLoop();
    this.#last = performance.now();
    this.stop();
  }
}
