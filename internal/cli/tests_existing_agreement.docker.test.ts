// Seam A tests of the agreement rule of tests.existing with a real Docker
// daemon (spec 17, ticket 01; findings T1 and T9). The fast tests of the rule
// are in tests_existing_agreement.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import {
  findingsOf,
  full,
  limitationOf,
  oneExecution,
  passedTitles,
} from "./suites.testutil.ts";

const existing = "tests.existing";

test("c8 passes the exit code of the runner through: a failing test under the wrapper ends the container with Mocha's own code, and no Gate says that results were lost", async (t) => {
  const original = copyProject(t, "failing-test");

  const r = await realRun(t, [
    "test",
    original,
    "--only",
    "tests.existing,tests.coverage",
  ]);

  assert.equal(r.code, 1, r.stderr);
  const s = full(r);
  const e = oneExecution(s, existing);
  assert.ok(
    e.command.some((word) => word.endsWith("/c8/bin/c8.js")),
    `the run is not wrapped by c8: ${e.command.join(" ")}`,
  );
  // Mocha exits with the number of failed tests, and c8 hands that on.
  assert.equal(e.tool?.exit_code, 1);
  assert.equal(e.status, "completed");
  const rules = findingsOf(s, existing).map((f) => f.rule_id);
  assert.deepEqual(rules, ["test-failed"]);
  assert.ok(!rules.includes("test-failures-not-recorded"), rules.join(","));
  assertNothingLeft(r);
});

test("a root after hook that ends the process with exit code 0 after every test passed gives a completed Suite with no Gate and the Limitation test_process_exited_early", async (t) => {
  const original = copyProject(t, "exit-in-root-hook");

  const r = await realRun(t, ["test", original, "--only", existing]);

  assert.equal(r.code, 0, r.stderr);
  const s = full(r);
  const e = oneExecution(s, existing);
  assert.equal(e.status, "completed", e.reason ?? "");
  assert.equal(e.gate, 0);
  assert.deepEqual(findingsOf(s, existing), []);
  assert.deepEqual(passedTitles(r, s, e), [
    "add adds two numbers",
    "add adds zero",
    "math is commutative",
  ]);
  const l = limitationOf(s, "test_process_exited_early");
  assert.ok(l !== undefined, JSON.stringify(s.limitations));
  assert.match(
    l.message,
    /^The test process of Suite `scripts\.test` ended itself/,
  );
  assertNothingLeft(r);
});
