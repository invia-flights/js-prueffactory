// Seam A test of a test script with a type check and a format check in front
// of Mocha, started through npx, with a real Docker daemon and the public npm
// registry (spec 17, G14). The two checks are left out and listed, the Mocha
// Suite runs.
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

test("a type check and a format check before npx mocha are left out, and the Mocha Suite runs", async (t) => {
  const original = copyProject(t, "type-check-before-mocha");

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
  const left = s.limitations.filter(
    (l) => l.reason_code === "test_step_left_out",
  );
  assert.equal(left.length, 2, JSON.stringify(s.limitations));
  const [first, second] = left;
  assert.ok(first && second);
  assert.ok(first.message.includes("`tsc --noEmit`"), first.message);
  assert.ok(first.message.includes("type check"), first.message);
  assert.ok(second.message.includes("`prettier --check .`"), second.message);
  assert.ok(second.message.includes("format check"), second.message);
  assertNothingLeft(r);
});
