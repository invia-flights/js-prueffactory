// The end of the process on an error that is not a usage error: an internal
// error. It prints the message and the stack, removes what the Run still
// holds and gives exit code 3, so that exit code 1 always means a Gate.
import type { Writable } from "node:stream";

import { ExpectedFailure } from "../failure/failure.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { GoError } from "../gocompat/os.ts";
import { cleanUp, defaultCleanupLimitMs } from "../lastresort/lastresort.ts";
import { ExitInternalError } from "../resultset/exitcode.ts";
import { TooLargeError } from "../snapshot/snapshot.ts";
import { InvalidReportError } from "../writer/writer.ts";
import { UsageError } from "./usage.ts";

/**
 * internalErrorText is the block of stderr for an internal error: it starts
 * with "internal error:" and shows the stack when the error has one.
 */
export function internalErrorText(err: unknown): string {
  if (err instanceof Error) {
    const stack = err.stack ?? "";
    const shown = stack.includes(err.message)
      ? stack
      : `${err.message}\n${stack}`;
    return `internal error: ${shown.trimEnd()}\n`;
  }
  return `internal error: ${errorMessage(err)}\n`;
}

/**
 * internalErrorExit ends the process's work on err: the block, the cleanup of
 * everything still held within defaultCleanupLimitMs, the lines of what is
 * left, exit code 3.
 *
 * The 60 seconds of the cleanup and the 10 seconds that cmd/js-prueffactory
 * waits for a Run to stop stay constants outside the table of limits: the
 * table reaches only `main`, and this path also ends the process from an
 * uncaught error, where no test can hand a table in and no variable may.
 */
export async function internalErrorExit(
  err: unknown,
  stderr: Writable,
): Promise<number> {
  stderr.write(internalErrorText(err));
  await cleanUp(defaultCleanupLimitMs, (line) => {
    stderr.write(line + "\n");
  });
  return ExitInternalError;
}

/**
 * isExpectedFailure says that err is one of the ways a Run ends without a
 * Report that its user can act on: the project is too large, the Budget ended
 * during the copy, the Report cannot be written or fails its validation. The
 * message is the whole answer. Any other error of a Run is a bug.
 */
export function isExpectedFailure(err: unknown): boolean {
  return (
    err instanceof ExpectedFailure ||
    err instanceof TooLargeError ||
    err instanceof InvalidReportError ||
    err instanceof GoError
  );
}

/**
 * failureExit is the end for an error that stops a command: a usage error or
 * an expected failure prints its message on one line; any other error is an
 * internal error.
 */
export function failureExit(err: unknown, stderr: Writable): Promise<number> {
  if (err instanceof UsageError || isExpectedFailure(err)) {
    stderr.write(`js-prueffactory: ${errorMessage(err)}\n`);
    return Promise.resolve(ExitInternalError);
  }
  return internalErrorExit(err, stderr);
}
