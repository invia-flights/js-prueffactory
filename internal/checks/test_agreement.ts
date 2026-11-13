// The agreement rule of tests.existing (spec 17, findings T1 and T9): a Suite
// is judged by two things that must agree, the events its reporter recorded
// and the way the test process ended. The end event alone no longer makes a
// Suite complete, and a process that ended itself with exit code 0 is not an
// aborted run when every test it announced had passed.
import type { ContainerResult } from "../docker/driver.ts";
import type { SuiteEvents } from "./test_events.ts";

/**
 * Judgement says what the events and the end of the process together mean:
 *
 * - "results_lost": the end event was written, no failure was recorded, and
 *   the process exited by itself with a non-zero code. The runner knows of a
 *   failure that the events do not hold.
 * - "exited_early": (Mocha only, see judge) the end event is missing, every
 *   announced test has a result and none failed, and the process ended itself with exit code 0,
 *   as a root hook that calls process.exit(0) leaves it.
 * - "as_before": every other case. The rest of the Suite's handling decides,
 *   so that a run that started and did not end is still a Gate, and every
 *   stop by the tool keeps the handling it had.
 */
export type Judgement = "results_lost" | "exited_early" | "as_before";

/**
 * failureRecorded says whether the events hold a failure: a failed test, a
 * failed hook or a test file that failed as a whole.
 */
export function failureRecorded(ev: SuiteEvents): boolean {
  return (
    ev.hooks.length > 0 ||
    ev.files.length > 0 ||
    ev.tests.some((t) => t.outcome === "failed")
  );
}

/**
 * stoppedByTheTool says whether the tool ended the process or the kernel
 * killed it for the memory limit. Such an end says nothing about what the
 * runner decided, so the agreement rule does not read it. (A time limit never
 * gets here: the container call ends with an error and has no exit code.)
 */
export function stoppedByTheTool(c: ContainerResult): boolean {
  return c.stoppedAfterGrace || c.oomKilled;
}

/**
 * judge applies the agreement rule to the events and the container's end. A
 * gap in the events says nothing about the run, so it is never judged.
 *
 * wholeSet says that the runner's reporter announces every test before the
 * first one runs, which is true for Mocha outside its parallel mode. Only
 * then does "every announced test has a result" mean that no test is left.
 * node:test announces a test when the runner reaches it, so a process that
 * ends itself early may have left tests that were never announced, and the
 * run keeps the Gate test-run-aborted.
 */
export function judge(
  ev: SuiteEvents,
  c: ContainerResult,
  wholeSet: boolean,
): Judgement {
  if (ev.incomplete || stoppedByTheTool(c)) {
    return "as_before";
  }
  if (ev.ended) {
    return !failureRecorded(ev) && c.exitCode !== 0
      ? "results_lost"
      : "as_before";
  }
  if (
    wholeSet &&
    ev.partial === "" &&
    ev.started &&
    c.exitCode === 0 &&
    ev.tests.length > 0 &&
    ev.tests.every((t) => t.outcome !== "") &&
    !failureRecorded(ev)
  ) {
    return "exited_early";
  }
  return "as_before";
}
