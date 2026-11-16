import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import {
  markerName,
  markerOnlyError,
  ReportFolderClaim,
} from "./reportfolder.ts";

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

// A marker that another process wrote is not the tool's: it may be any size.
// The message shows its first 4 KiB and says that the rest is left out.
test("a marker of 20 MiB is shown by its first 4 KiB in the usage error", (t) => {
  const dir = join(tempDir(t), "shared");
  mkdirSync(dir);
  const text =
    "run_id: run-huge\nhost: elsewhere\npid: 1\n" + "x".repeat(20 << 20);
  writeFileSync(join(dir, markerName), text);

  let message = "";
  try {
    ReportFolderClaim.claim(dir, holder("run-two"));
  } catch (err) {
    message = err instanceof Error ? err.message : "";
  }
  assert.match(message, /another Run is writing into this folder/);
  assert.match(message, /run_id: run-huge/);
  assert.match(message, /the marker is longer than 4 KiB/);
  assert.ok(message.length < 8192, String(message.length));
});

test("a marker of 20 MiB alone in the folder gives the usage error of a dead Run with its first 4 KiB", (t) => {
  const dir = join(tempDir(t), "shared");
  mkdirSync(dir);
  const text =
    "run_id: run-huge\nhost: elsewhere\npid: 1\n" + "x".repeat(20 << 20);
  writeFileSync(join(dir, markerName), text);

  const err = markerOnlyError(dir, dir);

  assert.match(err.message, /belongs to a Run that did not finish/);
  assert.match(err.message, /the marker is longer than 4 KiB/);
  assert.ok(err.message.length < 8192, String(err.message.length));
});

test("a marker of exactly 4 KiB is shown whole", (t) => {
  const dir = join(tempDir(t), "shared");
  mkdirSync(dir);
  const head = "run_id: run-edge\nhost: elsewhere\npid: 1\n";
  writeFileSync(join(dir, markerName), head + "y".repeat(4096 - head.length));

  const err = markerOnlyError(dir, dir);

  assert.doesNotMatch(err.message, /longer than 4 KiB/);
  assert.ok(err.message.includes("y".repeat(4096 - head.length)));
});
