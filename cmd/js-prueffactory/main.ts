// Command js-prueffactory checks a JavaScript project and reports the results.
// This file only wires the real process into cli.main; bin/js-prueffactory.js
// loads it once the Node version is known to be new enough.
import process from "node:process";

import { main } from "../../internal/cli/cli.ts";
import { withInterrupts } from "../../internal/cli/interrupt.ts";
import { ExitInterrupted } from "../../internal/resultset/exitcode.ts";

// The first SIGINT or SIGTERM cancels the Run, which cleans up and still
// writes a Report. The second one skips the Report.
const interrupts = withInterrupts();
const onSignal = (): void => {
  interrupts.interrupt();
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

// A reader that closes the pipe (`js-prueffactory list-checks . | head -1`)
// makes the next write fail. The output stops, and the failed write changes
// neither the exit code nor stderr: nothing here is an error of the tool.
const ignoreStreamError = (): void => undefined;
process.stdout.on("error", ignoreStreamError);
process.stderr.on("error", ignoreStreamError);

const code = await main(
  process.argv.slice(2),
  (name) => process.env[name] ?? "",
  process.stdout,
  process.stderr,
  interrupts.signal,
);
interrupts.stop();
process.off("SIGINT", onSignal);
process.off("SIGTERM", onSignal);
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
