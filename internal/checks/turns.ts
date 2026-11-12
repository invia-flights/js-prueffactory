// Turns lets a loop over many items watch the Run's signal and give the event
// loop a turn, so that an interrupt, the end of the Budget and the time limit
// of the Check get through while the loop works.
import { contextError } from "../docker/common.ts";

/** turnEveryMs is how often a loop gives the event loop a turn. */
const turnEveryMs = 50;

/** aborted reads signal.aborted anew (TypeScript keeps a narrowing across awaits). */
const aborted = (signal: AbortSignal): boolean => signal.aborted;

/**
 * Turns is the pace of one loop. Call next() once per item: it ends the
 * loop (it rejects as a Docker call does for a signal that has ended, with
 * "context canceled" or "context deadline exceeded") as soon as the signal
 * has ended, and after turnEveryMs of work it waits for the event loop, so
 * that the timers and the other work of the process run. The engine reads
 * the rejection of a Check whose signal has ended as the interrupt, the end
 * of the Budget or the time limit, whichever ended it.
 */
export class Turns {
  readonly #signal: AbortSignal;
  #last = Date.now();

  constructor(signal: AbortSignal) {
    this.#signal = signal;
  }

  /** stop throws when the signal has ended. */
  stop(): void {
    if (aborted(this.#signal)) {
      throw contextError(this.#signal);
    }
  }

  /** next is the call of a loop, once per item. */
  async next(): Promise<void> {
    this.stop();
    if (Date.now() - this.#last < turnEveryMs) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.#last = Date.now();
    this.stop();
  }
}
