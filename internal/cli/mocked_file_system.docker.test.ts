// Seam A test with a real Docker daemon and the public npm registry (spec 17,
// ticket 02; T1): the project's hooks replace the write functions of the file
// system for the length of each test, as mock-fs does, and one test fails while
// the mock is active. The reporter's write of that failure is refused, and the
// event must still reach the Report.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import {
  findingsOf,
  full,
  oneExecution,
  testCasesOf,
} from "./suites.testutil.ts";

const existing = "tests.existing";

test("a test that fails while the project mocks the file system is a Gate with its title and file, and the Run exits 1", async (t) => {
  const original = copyProject(t, "mocked-file-system");

  const r = await realRun(t, ["test", original, "--only", existing]);

  assert.equal(r.code, 1, r.stderr);
  const s = full(r);
  const e = oneExecution(s, existing);
  assert.equal(e.status, "completed");
  assert.equal(e.outcome, "failed");
  assert.equal(e.gate, 1);
  const fs = findingsOf(s, existing);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.ok(fs[0]?.gate);
  assert.equal(fs[0].locations[0]?.path, "test/add.test.js");
  const cases = testCasesOf(s, e.id);
  assert.equal(cases.length, 1, JSON.stringify(cases));
  assert.equal(cases[0]?.outcome, "failed");
  assert.equal(
    cases[0].full_title,
    "add with a mocked file system adds negative numbers",
  );
  assert.equal(cases[0].file, "test/add.test.js");
  assert.equal(s.summary.test_cases.failed, 1);
  assert.equal(s.summary.test_cases.passed, 1);
  assertNothingLeft(r);
});
