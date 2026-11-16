// Seam A test of a Mocha test that belongs to no test file, with a real
// Docker daemon and the public npm registry (spec 16, ticket 12; M4). A root
// hook of the project adds a test to the root suite while the Suite runs; its
// event has an empty file name. The fast counterpart is
// test_without_file.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import { full, oneExecution } from "./suites.testutil.ts";

const existing = "tests.existing";

test("a test that a root hook adds has no file: it counts, stays out of the test file list, and the Report is valid", async (t) => {
  const original = copyProject(t, "mocha-test-without-file");

  const r = await realRun(t, ["test", original, "--only", existing]);

  assert.notEqual(r.code, 3, r.stderr);
  const s = full(r);
  const e = oneExecution(s, existing);
  assert.equal(e.status, "completed");
  assert.deepEqual(
    s.inventory.test_files.map((f) => [f.file, f.found, f.passed]),
    [["test/own.test.js", 3, 3]],
  );
  assert.equal(s.inventory.tests[0]?.found, 4);
  assert.equal(s.summary.test_cases.passed, 4);
  const l = s.limitations.filter((x) => x.reason_code === "test_file_unknown");
  assert.equal(l.length, 1, JSON.stringify(s.limitations));
  assert.match(l[0]?.message ?? "", /^1 test has no test file/);
  assertNothingLeft(r);
});
