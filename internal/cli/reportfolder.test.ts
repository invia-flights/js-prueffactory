import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import { markerName, ReportFolderClaim } from "./reportfolder.ts";

const failOnWarning = (message: string): void => {
  assert.fail(message);
};

const holder = (runID: string) => ({
  runID,
  host: hostname(),
  pid: process.pid,
  start: new Date("2026-11-01T10:00:00.123Z"),
});

// Two Runs that both passed the check "absent or empty" before either made its
// marker meet here: the exclusive creation of the marker lets one through.
test("of two claims on one folder that both found it empty, only the first holds it", (t) => {
  const dir = join(tempDir(t), "shared");
  const first = ReportFolderClaim.claim(dir, holder("run-one"));

  assert.throws(
    () => ReportFolderClaim.claim(dir, holder("run-two")),
    /another Run is writing into this folder, or one died there[^]*run_id: run-one/,
  );

  // The loser touched nothing of the winner's.
  assert.deepEqual(readdirSync(dir), [markerName]);
  first.complete(failOnWarning);
  assert.deepEqual(readdirSync(dir), []);
});

test("the marker holds the start time to the second", (t) => {
  const dir = join(tempDir(t), "shared");
  ReportFolderClaim.claim(dir, holder("run-one"));

  assert.throws(
    () => ReportFolderClaim.claim(dir, holder("run-two")),
    /started_at: 2026-11-01T10:00:00Z\n?/,
  );
});

test("a claim that lost does not remove the folder the winner made", (t) => {
  const dir = join(tempDir(t), "shared");
  const first = ReportFolderClaim.claim(dir, holder("run-one"));
  assert.throws(() => ReportFolderClaim.claim(dir, holder("run-two")));

  assert.ok(existsSync(join(dir, markerName)));
  first.release(failOnWarning);
  assert.ok(!existsSync(dir), "the winner made the folder and releases it");
});
