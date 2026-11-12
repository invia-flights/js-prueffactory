// Shared by the tests of a tool that is killed, fails or prints what the
// reader cannot read (tool_failures*.test.ts): the answer of a container that
// the kernel killed for memory and readers of what a Run against the stand-in
// docker reported.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Answer } from "../testkit/docker.testutil.ts";
import { artifactOf, lintReport, oneExecution } from "./lint.testutil.ts";
import type { StandInRun } from "./standin_run.testutil.ts";
import type { Execution } from "./suites.testutil.ts";

/** killed is what the kernel's out-of-memory kill leaves of a container. */
export const killed: Answer = {
  exit: 137,
  oomKilled: true,
  stderr: "Killed: stand-in out of memory\n",
};

/**
 * othersCompleted asserts that every selected, applicable Check but the named
 * ones ended completed: one tool that fails does not stop the rest of the Run.
 */
export function othersCompleted(
  r: StandInRun,
  except: readonly string[],
): void {
  const rest = lintReport(r)
    .checks.filter(
      (c) =>
        c.selected &&
        c.applicability !== "not_applicable" &&
        !except.includes(c.check_id),
    )
    .filter((c) => c.status !== "completed")
    .map((c) => `${c.check_id}: ${c.status} ${String(c.reason_code)}`);
  assert.deepEqual(rest, []);
}

/** execution is the one execution of a Check in the Run's Report. */
export function execution(r: StandInRun, id: string): Execution {
  return oneExecution(lintReport(r), id);
}

/** artifactText is the text of the artifact of an execution whose path ends in name. */
export function artifactText(
  r: StandInRun,
  e: Execution,
  name: string,
): string {
  const a = artifactOf(lintReport(r), e, name);
  assert.ok(a, `${e.check_id} has no artifact ${name}`);
  return readFileSync(join(r.reportDir, a.path), "utf8");
}
