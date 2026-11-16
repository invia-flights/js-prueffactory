// The swap limit and the log options of a create call (spec 21, ticket 23,
// finding D12) are new next to the `--cpus` and `--memory` flags that the
// recorded answers of the Go build hold. A test that compares a create call
// with such an answer states the new flags itself and compares the rest.
import assert from "node:assert/strict";

/**
 * withoutSwapAndLogLimits checks that a `create` call of a container that has
 * a memory limit carries a swap limit equal to it and the json-file log
 * driver with two files of 64 MiB, right after `--memory`, and returns the
 * call without those flags. Any other call is returned as it is.
 */
export function withoutSwapAndLogLimits(call: string[]): string[] {
  const i = call.indexOf("--memory");
  if (call[0] !== "create" || i < 0) {
    return call;
  }
  assert.deepEqual(call.slice(i + 2, i + 10), [
    "--memory-swap",
    call[i + 1],
    "--log-driver",
    "json-file",
    "--log-opt",
    "max-size=64m",
    "--log-opt",
    "max-file=2",
  ]);
  return [...call.slice(0, i + 2), ...call.slice(i + 10)];
}
