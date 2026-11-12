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
  const snap = { compare: () => [] } as unknown as Snapshot;

  await verifyOriginal(r, snap, new AbortController().signal);

  assert.deepEqual(r.limitations, []);
  assert.equal(r.unverified, false);
  assert.match(lines.text, /the Original is unchanged\n/);
});
