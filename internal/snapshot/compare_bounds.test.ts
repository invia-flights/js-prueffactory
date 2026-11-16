// The final comparison of the Snapshot with the Original (Snapshot.compare)
// on a project of hostile size (spec 22, review of ticket 21; rules 2 and 3 of
// AGENTS.md): its work grows with the number of paths and with their length,
// never with the square of the depth, and it gives the event loop a turn and
// watches the signal of the Run while it works. The Snapshot is built by hand:
// a real project of this size would cost minutes to make.
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { AbortedError, Snapshot } from "./snapshot.ts";
import { tempDir, write } from "./snapshot.testutil.ts";

type Scan = ConstructorParameters<typeof Snapshot>[1];

// snapshotOf is a Snapshot that holds the given paths, all of them regular
// files, and nothing else.
function snapshotOf(paths: readonly string[]): Snapshot {
  const entries = new Map<string, string>();
  const states = new Map<string, string>();
  for (const p of paths) {
    entries.set(p, "00");
    states.set(p, "file 644");
  }
  const scan: Scan = {
    hash: "",
    entries,
    states,
    unreadable: [],
    limitations: [],
  };
  return new Snapshot("/nonexistent/js-prueffactory-test", scan, []);
}

const isRoot = process.getuid?.() === 0;

test("a comparison of a Snapshot of many paths ends with AbortedError when the signal ends while it compares", async (t) => {
  const root = tempDir(t);
  write(root, "a.txt", "a");
  const paths: string[] = [];
  for (let i = 0; i < 600_000; i++) {
    paths.push(`wide/dir${String(i % 50)}/file${String(i)}.js`);
  }
  const snap = snapshotOf(paths);
  const stop = new AbortController();
  // The scan of the tiny Original is over in a moment; the work after it is
  // what the signal has to reach.
  const timer = setTimeout(() => {
    stop.abort();
  }, 5);
  t.after(() => {
    clearTimeout(timer);
  });

  await assert.rejects(
    snap.compare(root, { signal: stop.signal }),
    (err: unknown) => err instanceof AbortedError,
  );
});

// deepPaths are a few files at the bottom of a folder tree of the given depth.
function deepPaths(depth: number, files: number): string[] {
  const dir = "d/".repeat(depth);
  const out: string[] = [];
  for (let i = 0; i < files; i++) {
    out.push(`${dir}f${String(i)}.js`);
  }
  return out;
}

// The work is linear in the length of the paths. Quadratic work on 40 files
// at depth 40,000 is some 10^11 characters hashed and takes many seconds;
// the linear one takes well under a second. The bound is a generous multiple
// of what the linear one takes on a loaded machine.
const bound = 3_000;

test("a comparison of deep paths takes time in proportion to their length", async (t) => {
  const root = tempDir(t);
  write(root, "a.txt", "a");
  const paths = deepPaths(40_000, 40);
  const snap = snapshotOf(paths);

  const began = Date.now();
  const found = await snap.compare(root, {});

  assert.ok(Date.now() - began < bound, "the comparison took too long");
  assert.deepEqual(found.changed, [...paths, "a.txt"].sort());
  assert.deepEqual(found.unreadable, []);
});

test(
  "paths below an unreadable folder stay unreported and deep paths beside it are compared in linear time",
  { skip: isRoot ? "root can read every folder" : false },
  async (t) => {
    const root = tempDir(t);
    write(root, "locked/x.js", "x");
    const deep = deepPaths(40_000, 40);
    const hiddenOnes = ["locked/gone.js", "locked/sub/gone.js"];
    const snap = snapshotOf([...deep, ...hiddenOnes]);
    chmodSync(join(root, "locked"), 0);
    let found;
    const began = Date.now();
    try {
      found = await snap.compare(root, {});
    } finally {
      // node:test runs after hooks first-in first-out: unlock before the
      // temporary folder is removed.
      chmodSync(join(root, "locked"), 0o755);
    }

    assert.ok(Date.now() - began < bound, "the comparison took too long");
    assert.deepEqual(found.unreadable, ["locked"]);
    assert.deepEqual(found.changed, [...deep, "locked"].sort());
  },
);
