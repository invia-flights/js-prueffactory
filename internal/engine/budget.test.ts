import assert from "node:assert/strict";
import { test } from "node:test";

import { withCancel, withTimeout } from "../gocompat/context.ts";
import { minute } from "../gocompat/time.ts";
import {
  StatusBudgetExhausted,
  StatusCancelled,
  StatusTimedOut,
} from "../resultset/types.ts";
import {
  endReason,
  isTestSuite,
  parallelism,
  reserveStart,
  timeLimit,
} from "./budget.ts";

const GiB = 1024 ** 3;

test("parallelism is the smallest of half the daemon CPUs, its memory in 4 GiB and four, and at least one", () => {
  // [CPUs, memory in bytes, number of Checks in parallel]
  const table: [number, number, number][] = [
    // The CPUs alone, with memory in plenty.
    [0, 64 * GiB, 1],
    [1, 64 * GiB, 1],
    [2, 64 * GiB, 1],
    [3, 64 * GiB, 1],
    [4, 64 * GiB, 2],
    [6, 64 * GiB, 3],
    [8, 64 * GiB, 4],
    [9, 64 * GiB, 4],
    [16, 64 * GiB, 4],
    // The memory lowers the number: the boundaries at 4, 8, 12 and 16 GiB.
    [16, 4 * GiB - 1, 1],
    [16, 4 * GiB, 1],
    [16, 8 * GiB - 1, 1],
    [16, 8 * GiB, 2],
    [16, 12 * GiB - 1, 2],
    [16, 12 * GiB, 3],
    [16, 16 * GiB - 1, 3],
    [16, 16 * GiB, 4],
    // The CPUs lower it below what the memory allows.
    [2, 16 * GiB, 1],
    [4, 16 * GiB, 2],
    // The daemon with 8 CPUs and 8 GiB, and with 3 GiB.
    [8, 8 * GiB, 2],
    [8, 3 * GiB, 1],
    // A daemon that reports no memory is judged by its CPUs alone.
    [8, 0, 4],
    [4, 0, 2],
    [1, 0, 1],
  ];
  for (const [cpus, memory, want] of table) {
    assert.equal(
      parallelism(cpus, memory).checks,
      want,
      `parallelism(${String(cpus)} CPUs, ${String(memory)} bytes)`,
    );
  }
});

test("parallelism says when the memory lowered the number and when the daemon has less than one container may use", () => {
  assert.deepEqual(parallelism(8, 8 * GiB), {
    checks: 2,
    byCPUs: 4,
    memoryLowered: true,
    lowMemory: false,
  });
  assert.deepEqual(parallelism(8, 3 * GiB), {
    checks: 1,
    byCPUs: 4,
    memoryLowered: true,
    lowMemory: true,
  });
  // Memory in plenty, and memory that is not the reason.
  assert.equal(parallelism(16, 64 * GiB).memoryLowered, false);
  assert.equal(parallelism(2, 64 * GiB).memoryLowered, false);
  // One at a time because of the CPUs, and little memory: only the warning.
  assert.deepEqual(parallelism(2, 3 * GiB), {
    checks: 1,
    byCPUs: 1,
    memoryLowered: false,
    lowMemory: true,
  });
  // No figure: no lowering and no warning.
  assert.deepEqual(parallelism(8, 0), {
    checks: 4,
    byCPUs: 4,
    memoryLowered: false,
    lowMemory: false,
  });
});

test("time limits", () => {
  // Go: TestTimeLimits, TestTheChecksThatRunTheRegistryDataStepHaveFiveMinutes
  assert.equal(timeLimit("package.install"), 15n * minute);
  assert.equal(timeLimit("tests.existing"), 30n * minute);
  assert.equal(timeLimit("syntax.parse"), 10n * minute);
  assert.equal(timeLimit("lint.existing"), 10n * minute);
  assert.equal(timeLimit("deps.deprecated"), 5n * minute);
  assert.equal(timeLimit("deps.outdated"), 5n * minute);
  assert.equal(timeLimit("tests.flaky"), 24n * 60n * minute);
  for (const id of [
    "tests.existing",
    "tests.coverage",
    "runtime.warnings",
    "tests.flaky",
    "runtime.unhandled-rejections",
  ]) {
    assert.ok(isTestSuite(id), id);
  }
  assert.ok(!isTestSuite("package.install"));
});

test("an execution that runs the Suites of a package once has the limit of a Suite run for each of them", () => {
  assert.equal(timeLimit("tests.existing", undefined, 1), 30n * minute);
  assert.equal(timeLimit("tests.existing", undefined, 2), 60n * minute);
  assert.equal(timeLimit("tests.coverage", undefined, 3), 90n * minute);
  assert.equal(timeLimit("runtime.warnings", undefined, 2), 60n * minute);
  // No Suite is no run, and every other Check has its limit whatever the count.
  assert.equal(timeLimit("tests.existing", undefined, 0), 30n * minute);
  assert.equal(timeLimit("syntax.parse", undefined, 3), 10n * minute);
  assert.equal(timeLimit("tests.flaky", undefined, 3), 24n * 60n * minute);
});

test("work ends when the reserve starts, sixty seconds before the Budget ends", () => {
  // Go: TestWorkEndsWhenTheReserveStartsSixtySecondsBeforeTheBudgetEnds
  const start = 1_234_567;
  assert.equal(reserveStart(start, 30n * minute), start + 29 * 60_000);
});

test("why an execution ended", async () => {
  // Go: TestWhyAnExecutionEnded
  const run = withCancel();
  const budget = withCancel(run.signal);
  const own = withTimeout(budget.signal, 1n);
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.equal(
    endReason(run.signal, budget.signal, own.signal),
    StatusTimedOut,
  );
  budget.cancel();
  assert.equal(
    endReason(run.signal, budget.signal, own.signal),
    StatusBudgetExhausted,
  );
  run.cancel();
  assert.equal(
    endReason(run.signal, budget.signal, own.signal),
    StatusCancelled,
  );
  const fresh = withCancel();
  assert.equal(endReason(fresh.signal, fresh.signal, fresh.signal), null);
});
