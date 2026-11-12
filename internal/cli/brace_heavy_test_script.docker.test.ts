// Seam A test of a test script with 18 brace groups, with a real Docker
// daemon and the public npm registry (spec 15, G4). Discovery stops at 1,024
// patterns and says so; the Suite still runs and its tests are counted.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import {
  counts,
  full,
  inventoryOf,
  oneExecution,
  passedTitles,
} from "./suites.testutil.ts";

const existing = "tests.existing";

test("an 18-group test script runs its Suite, counts the tests and holds the Limitation", async (t) => {
  const original = copyProject(t, "brace-heavy-test-script");

  const r = await realRun(t, ["test", original, "--only", existing]);

  assert.equal(r.code, 0, r.stderr);
  const s = full(r);
  const e = oneExecution(s, existing);
  assert.equal(e.status, "completed");
  assert.equal(e.outcome, "passed");
  assert.deepEqual(passedTitles(r, s, e), ["add adds two numbers"]);
  assert.deepEqual(
    inventoryOf(s, e.context_id),
    counts(e.context_id, { found: 1, run: 1, passed: 1 }),
  );
  const limits = s.limitations.filter(
    (l) => l.reason_code === "test_file_patterns_too_complex",
  );
  assert.equal(limits.length, 1, JSON.stringify(s.limitations));
  assert.equal(
    limits[0]?.message,
    "the test file patterns of a test script expand to more than 1,024 patterns and were not used to find test files",
  );
  assert.equal(limits[0].path, "package.json");
  assertNothingLeft(r);
});
