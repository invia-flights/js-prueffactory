// Steps are how Discovery works in two forms from one text. A function that
// loops over files or packages is a generator that yields at each item. The
// synchronous form (finish) runs it to its end at once, as Discovery always
// did. The interruptible form (finishAsync) gives the event loop a turn now
// and then and stops when the Run's signal has ended, so that an interrupt
// gets through while Discovery works (spec 15, ticket 09).
import { Turns } from "../checks/turns.ts";

/** Steps is work that yields between its items and returns T at its end. */
export type Steps<T> = Generator<undefined, T, undefined>;

/** finish runs the steps to their end without a turn of the event loop. */
export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done === true) {
      return next.value;
    }
  }
}

/**
 * finishAsync runs the steps and gives the event loop a turn at least every
 * 50 ms. It rejects as a Docker call does for a signal that has ended
 * ("context canceled" or "context deadline exceeded") as soon as the signal
 * has ended; the steps are not run any further.
 */
export async function finishAsync<T>(
  steps: Steps<T>,
  signal: AbortSignal,
): Promise<T> {
  const turns = new Turns(signal);
  for (;;) {
    await turns.next();
    const next = steps.next();
    if (next.done === true) {
      return next.value;
    }
  }
}
