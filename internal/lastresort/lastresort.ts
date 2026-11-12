// What the tool removes when it ends on an error nothing planned for. Parts of
// a Run that own something outside the process (Docker resources, the
// temporary folder, the report folder) hold it here for as long as they own it.
// The normal ends of a Run clean up themselves and give the hold back. The end
// on an internal error, which can come from a handler that no Run owns (an
// uncaught exception, an unhandled rejection), calls cleanUp: it removes what
// is still held, newest first, within a time limit.
import { errorMessage } from "../gocompat/errors.ts";

/** Held is something to remove when the process ends on an internal error. */
export interface Held {
  /** cleanup removes it. It may fail or hang; cleanUp copes with both. */
  cleanup(): void | Promise<void>;
  /**
   * leftovers are lines for what cleanup could not remove, with the command
   * that removes it. They are printed last. Without this, nothing is listed.
   */
  leftovers?(): readonly string[];
}

const held = new Set<Held>();

/**
 * hold registers h. The returned function gives it back and says whether it
 * was still held, which it is not after a cleanUp.
 */
export function hold(h: Held): () => boolean {
  held.add(h);
  return () => held.delete(h);
}

/** defaultCleanupLimitMs is the time the internal error path gives its cleanup. */
export const defaultCleanupLimitMs = 60_000;

/**
 * cleanUp runs the cleanup of everything held, newest first, and gives up
 * after limitMs. A cleanup that fails or runs out of time is a warning on
 * `write`; the lines of what is left come last. Nothing is held afterwards.
 */
export async function cleanUp(
  limitMs: number,
  write: (line: string) => void,
): Promise<void> {
  const all = [...held].reverse();
  held.clear();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, limitMs);
  });
  const work = (async (): Promise<"done"> => {
    for (const h of all) {
      try {
        await h.cleanup();
      } catch (err) {
        write(`js-prueffactory: warning: cleanup failed: ${errorMessage(err)}`);
      }
    }
    return "done";
  })();
  const outcome = await Promise.race([work, timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    write(
      `js-prueffactory: warning: the cleanup did not finish within ${String(limitMs / 1000)}s; it was given up`,
    );
  }
  for (const h of all) {
    try {
      for (const line of h.leftovers?.() ?? []) {
        write(line);
      }
    } catch {
      // a list that cannot be made changes nothing here
    }
  }
}
