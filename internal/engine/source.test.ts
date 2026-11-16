import assert from "node:assert/strict";
import { test } from "node:test";

import type { Snapshot } from "../snapshot/snapshot.ts";
import { Lines, runState } from "./engine.testutil.ts";
import { Logger } from "../progress/progress.ts";
import { verifyOriginal } from "./source.ts";

// The final hash pass of the Original. Seam A (internal/cli/original.test.ts)
// cannot make this pass throw: it counts every path it cannot read as a path
// that changed. So the branch for a pass that fails is tested here, with a
// Snapshot whose compare throws.

test("a final hash pass that fails gives original_not_verified, no changed paths and a warning", async (t) => {
  const lines = new Lines();
  const r = runState(t, { log: new Logger(lines) });
  const snap = {
    compare: () => {
      throw new Error("stand-in: the disk went away");
    },
  } as unknown as Snapshot;
  r.changed = ["left-over.js"];

  await verifyOriginal(r, snap, new AbortController().signal);

  assert.deepEqual(r.limitations, [
    {
      reason_code: "original_not_verified",
      message:
        "the Original could not be re-hashed at the end of the Run: stand-in: the disk went away",
      check_id: null,
      path: null,
    },
  ]);
  assert.equal(r.unverified, true);
  assert.deepEqual(r.changed, []);
  assert.match(
    lines.text,
    /warning: cannot re-hash the Original: stand-in: the disk went away\n/,
  );
  assert.doesNotMatch(lines.text, /the Original is unchanged/);
});

test("a final hash pass that finds nothing says that the Original is unchanged and adds no Limitation", async (t) => {
  const lines = new Lines();
  const r = runState(t, { log: new Logger(lines) });
  const snap = {
    compare: () => ({ changed: [], unreadable: [] }),
  } as unknown as Snapshot;

  await verifyOriginal(r, snap, new AbortController().signal);

  assert.deepEqual(r.limitations, []);
  assert.equal(r.unverified, false);
  assert.match(lines.text, /the Original is unchanged\n/);
});

test("a folder the final pass could not read gives original_not_verified with its path, keeps the changed paths and does not say unchanged", async (t) => {
  const lines = new Lines();
  const r = runState(t, { log: new Logger(lines) });
  const snap = {
    compare: () => ({ changed: ["a.js"], unreadable: ["src/locked", "z"] }),
  } as unknown as Snapshot;

  await verifyOriginal(r, snap, new AbortController().signal);

  assert.deepEqual(
    r.limitations.map((l) => [l.reason_code, l.path]),
    [
      ["original_not_verified", "src/locked"],
      ["original_changed", null],
    ],
  );
  assert.match(
    r.limitations[0]?.message ?? "",
    /^2 folder\(s\) of the Original could not be read at the end of the Run/,
  );
  assert.equal(r.unverified, true);
  assert.deepEqual(r.changed, ["a.js"]);
  assert.doesNotMatch(lines.text, /the Original is unchanged/);
});

test("an unreadable project folder gives original_not_verified without a path", async (t) => {
  const r = runState(t, { log: new Logger(new Lines()) });
  const snap = {
    compare: () => ({ changed: [], unreadable: ["."] }),
  } as unknown as Snapshot;

  await verifyOriginal(r, snap, new AbortController().signal);

  assert.deepEqual(
    r.limitations.map((l) => [l.reason_code, l.path]),
    [["original_not_verified", null]],
  );
  assert.equal(r.unverified, true);
});
