// Command js-prueffactory checks a JavaScript project and reports the results.
// This file only wires the real process into cli.main; bin/js-prueffactory.js
// loads it once the Node version is known to be new enough.
import process from "node:process";

import { main } from "../../internal/cli/cli.ts";
import { internalErrorExit } from "../../internal/cli/internal_error.ts";
import { withInterrupts } from "../../internal/cli/interrupt.ts";
import { ExitInterrupted } from "../../internal/resultset/exitcode.ts";

// The first SIGINT, SIGTERM or SIGHUP (a closed terminal, a dropped SSH
// session) cancels the Run, which cleans up and still writes a Report. The
// second one, of any of the three, skips the Report.
const interrupts = withInterrupts();
const onSignal = (): void => {
  interrupts.interrupt();
};
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
for (const signal of signals) {
  process.on(signal, onSignal);
}

// A reader that closes the pipe (`js-prueffactory list-checks . | head -1`)
// makes the next write fail. The output stops, and the failed write is not an
// error of the tool: it changes neither the exit code nor stderr.
const ignoreStreamError = (): void => undefined;
process.stdout.on("error", ignoreStreamError);

// The one exception is the stderr of a Run (`js-prueffactory test . 2>&1 |
// head`). Nobody reads the progress any more, so the first failed write counts
// as the first interrupt: the Run cancels, cleans up, writes its Report and
// exits 130. Later writes fail and are dropped. An interrupt that came
// earlier stays the first one, so that a closed stderr never turns a Ctrl-C
// into the hard stop that skips the Report.
const startsRun = ["test", "benchmark"].includes(process.argv[2] ?? "");
let stderrFailed = false;
process.stderr.on("error", () => {
  if (startsRun && !stderrFailed && !interrupts.signal.aborted) {
    interrupts.interrupt();
  }
  stderrFailed = true;
});

// An error that nothing caught, whether main's promise rejects with it or it
// comes from a timer, an event handler or a promise nobody awaits, ends the
// tool the same way: a Run that is still going is stopped as by a second
// interrupt (no Report), then "internal error:" with the stack, the cleanup of
// what is still held (60 seconds at most) and exit code 3. Exit code 1 is left
// to Gates. The first error counts; one that comes later starts nothing new.
// The Run gets this long to stop; the block must not wait for a Run that hangs.
const stopWaitMs = 10_000;
let stopped: Promise<void> = Promise.resolve();
let ending: Promise<never> | undefined;
const endOnInternalError = (err: unknown): Promise<never> => {
  ending ??= (async (): Promise<never> => {
    interrupts.interrupt();
    interrupts.interrupt();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      stopped,
      new Promise((resolve) => {
        timer = setTimeout(resolve, stopWaitMs);
      }),
    ]);
    clearTimeout(timer);
    return process.exit(await internalErrorExit(err, process.stderr));
  })();
  return ending;
};
process.on("uncaughtException", (err) => {
  void endOnInternalError(err);
});
process.on("unhandledRejection", (reason) => {
  void endOnInternalError(reason);
});

const running = main(
  process.argv.slice(2),
  (name) => process.env[name] ?? "",
  process.stdout,
  process.stderr,
  interrupts.signal,
);
// stopped settles when main has ended, whatever way.
stopped = running.then(
  () => undefined,
  () => undefined,
);
const code = await running.catch(endOnInternalError);
if (ending !== undefined) {
  // An internal error is ending the tool: the exit code is its, not main's.
  await ending;
}
interrupts.stop();
for (const signal of signals) {
  process.off(signal, onSignal);
}
// exitCode instead of process.exit, so that output still queued for a pipe
// is written before the process ends.
process.exitCode = code;
if (
  code === ExitInterrupted &&
  process.argv[2] === "list-checks" &&
  process.stdout.writableLength > 0
) {
  // An interrupt ends list-checks at once. The rest of its listing waits in a
  // pipe whose reader does not read, and nobody wants it any more.
  process.exit(code);
}
