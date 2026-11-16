// Seam A against a Docker daemon (spec 17, ticket 05; finding T2): a node:test
// project whose first test file leaves a server open. `node --test` waits for
// the file's process, so before this fix the Suite ended `timed_out` after 30
// minutes. Now the reporter ends the run 30 seconds after the last test and
// the host stops the container after its grace period of 30 seconds; the
// results are kept, and runtime.warnings names the file.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import { findingsOf, full, oneExecution } from "./suites.testutil.ts";

const existing = "tests.existing";
const warnings = "runtime.warnings";

test("a node:test file that keeps a server open is stopped after the last test, its results are kept, and the Finding names the file", async (t) => {
  const original = copyProject(t, "node-test-open-handle");

  const r = await realRun(t, [
    "test",
    original,
    "--only",
    `${existing},${warnings}`,
  ]);

  assert.equal(r.code, 0, `the hang is no Gate\n${r.stderr}`);
  const s = full(r);
  const tests = oneExecution(s, existing);
  assert.equal(tests.status, "completed", tests.reason ?? "");
  assert.equal(tests.outcome, "passed", "every result was recorded");
  // 30 seconds without an event, then the 30 seconds of the host's grace
  // period; the bound is a generous multiple of that, not 30 minutes.
  assert.ok(
    tests.duration_ms !== null &&
      tests.duration_ms >= 30_000 &&
      tests.duration_ms < 240_000,
    `the suite took ${String(tests.duration_ms)} ms`,
  );
  assert.deepEqual(s.summary.test_cases, {
    passed: 3,
    failed: 0,
    skipped: 0,
    todo: 0,
    never_run: 0,
  });
  assert.equal(oneExecution(s, warnings).status, "completed");
  const fs = findingsOf(s, warnings);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.rule_id, "process-did-not-exit");
  assert.ok(fs[0].message.includes("test/a-server.test.js"), fs[0].message);
  assert.ok(!fs[0].message.includes("b-numbers"), fs[0].message);
  assert.equal(findingsOf(s, existing).length, 0);
  assertNothingLeft(r);
});
