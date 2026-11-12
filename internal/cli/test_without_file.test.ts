// Seam A with the stand-in docker (spec 16, ticket 12; M4): a test the
// reporter reports without a test file, such as one that a `--require` file
// adds to Mocha's root suite while the Suite runs. Its event has an empty file
// name, and the Inventory's test file list may not hold an empty name (the
// schema refuses one), or the whole Run would end with exit code 3 and
// `report.invalid.json`. node-test has no dependencies, so its project runs
// in a container that exits with 0; the event lines are the ones Mocha's
// reporter writes (see test_events_mocha.test.ts).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  endLine,
  eventFileOf,
  eventTestFile,
  foundLine,
  resultLine,
} from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { full, type Full } from "./suites.testutil.ts";

const existing = "tests.existing";

function run(t: TestContext, events: string[]): Promise<StandInRun> {
  const original = copyProject(t, "node-test");
  return standInRun(t, ["test", original, "--only", existing], {
    containers: [eventFileOf(Buffer.from(events.join("")))],
  });
}

// resultWithoutFile is the result of a test that was never announced and
// belongs to no file: the event Mocha's reporter writes for a test that was
// added to the root suite after the files were loaded.
const resultWithoutFile = (title: string): string =>
  JSON.stringify({
    ev: "result",
    outcome: "passed",
    duration: 0,
    err: null,
    file: "",
    title,
    fullTitle: title,
    suitePath: [],
  }) + "\n";

function limitationsOf(s: Full): Full["limitations"] {
  return s.limitations.filter((l) => l.reason_code === "test_file_unknown");
}

test("tests without a file stay out of the Inventory's test file list, count in the Suite's results, and the Report stays valid", async (t) => {
  const r = await run(t, [
    foundLine(1),
    resultLine(1),
    resultWithoutFile("added by a require file"),
    resultWithoutFile("added by a second hook"),
    endLine,
  ]);

  assert.notEqual(r.code, 3, r.stderr);
  assert.doesNotMatch(r.stderr, /failed its own validation/);
  const s = full(r);
  assert.deepEqual(
    s.inventory.test_files.map((f) => [f.file, f.found, f.passed]),
    [[eventTestFile.replace("/work/", ""), 1, 1]],
  );
  assert.equal(s.inventory.tests[0]?.found, 3);
  assert.deepEqual(s.summary.test_cases, {
    passed: 3,
    failed: 0,
    skipped: 0,
    todo: 0,
    never_run: 0,
  });
  const l = limitationsOf(s);
  assert.equal(l.length, 1, JSON.stringify(s.limitations));
  assert.equal(l[0]?.check_id, existing);
  assert.match(l[0].message, /^2 tests have no test file/);
});

test("a Suite whose tests all have a file gets no Limitation test_file_unknown", async (t) => {
  const r = await run(t, [foundLine(1), resultLine(1), endLine]);

  const s = full(r);
  assert.deepEqual(limitationsOf(s), []);
  assert.equal(s.inventory.test_files.length, 1);
});
