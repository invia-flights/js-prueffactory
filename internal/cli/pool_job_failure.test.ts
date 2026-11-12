import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test, type TestContext } from "node:test";

import { impl } from "../checks/checks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

// A job of the scheduler that fails on its own (here a Check whose result the
// engine cannot read) ends its own execution as tool_error with the reason
// code internal_error. The other executions finish, the Run writes its
// Report, and the process does not end with an unhandled rejection.

function brokenResult(): never {
  throw new Error("this result cannot be read");
}

async function runWithBrokenCheck(t: TestContext) {
  const original = copyProject(t, "typed-js-handlers");
  // quality.size runs natively; its result throws when the engine reads it.
  mock.method(impl("quality.size"), "run", () =>
    Promise.resolve({
      status: "completed",
      get limitations(): never {
        return brokenResult();
      },
    }),
  );
  t.after(() => {
    mock.restoreAll();
  });
  return standInRun(t, [
    "test",
    original,
    "--only",
    "quality.size",
    "--only",
    "quality.suppressions",
  ]);
}

test(
  "a job that fails ends its own execution as tool_error internal_error and the Run still writes its Report",
  { timeout: 60_000 },
  async (t) => {
    const r = await runWithBrokenCheck(t);

    const broken = r.report.checks.find((c) => c.check_id === "quality.size");
    assert.deepEqual(
      [broken?.status, broken?.reason_code],
      ["tool_error", "internal_error"],
    );
    assert.equal(
      reasonOf(r, "quality.size"),
      "the execution failed inside the tool: Error",
    );
    const other = r.report.checks.find(
      (c) => c.check_id === "quality.suppressions",
    );
    assert.equal(other?.status, "completed");
    // Exit code 2: the Report is incomplete, no Gate fired.
    assert.equal(r.code, 2, r.stderr);
    assert.ok(r.reportDir !== "", "no report folder was printed");
    assert.equal(r.report.run.status, "incomplete");
    assert.match(r.stderr, /internal error in quality\.size/);
  },
);

test(
  "a Check that throws is reported with a fixed reason and the class of the error; the message and the stack go to stderr only",
  { timeout: 60_000 },
  async (t) => {
    const canary =
      "CANARY-tool-text-sk_prod_0123456789abcdef /private/host/path";
    const original = copyProject(t, "typed-js-handlers");
    mock.method(impl("quality.size"), "run", () =>
      Promise.reject(new TypeError(canary)),
    );
    t.after(() => {
      mock.restoreAll();
    });

    const r = await standInRun(t, ["test", original, "--only", "quality.size"]);

    const broken = r.report.checks.find((c) => c.check_id === "quality.size");
    assert.deepEqual(
      [broken?.status, broken?.reason_code],
      ["tool_error", "internal_error"],
    );
    assert.equal(
      reasonOf(r, "quality.size"),
      "the execution failed inside the tool: TypeError",
    );
    for (const file of ["report.json", "report.md"]) {
      assert.ok(
        !readFileSync(join(r.reportDir, file), "utf8").includes("CANARY"),
        file,
      );
    }
    assert.match(r.stderr, /internal error in quality\.size: CANARY-tool-text/);
  },
);
