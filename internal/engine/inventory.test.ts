// The Inventory step of a Run records the file hashes after the Checks and
// before the Snapshot copy goes (spec 25, ticket 16). That no Selection takes
// the hashes out is shown by internal/cli/inventory_hashes.test.ts.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { runState } from "./engine.testutil.ts";
import { recordFileHashes } from "./inventory.ts";

test("the step records the hashes of the Snapshot's files", async (t) => {
  const r = runState(t);
  const dir = r.snap?.dir ?? "";
  writeFileSync(join(dir, "package.json"), "{}");
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test", "app.test.js"), "// test\n");

  await recordFileHashes(r, new AbortController().signal, dir, discover(dir));

  assert.deepEqual(
    r.fileHashes.map((h) => [h.path, h.role]),
    [
      ["package.json", "manifest"],
      ["test/app.test.js", "test_code"],
    ],
  );
  assert.deepEqual(r.limitations, []);
});

test("an interrupted Run records no hashes, before the step and in the middle of it", async (t) => {
  const r = runState(t);
  const dir = r.snap?.dir ?? "";
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  const proj = discover(dir);

  await recordFileHashes(r, AbortSignal.abort(), dir, proj);
  assert.deepEqual(r.fileHashes, []);

  // The signal ends while the step waits for its first turn.
  const c = new AbortController();
  const step = recordFileHashes(r, c.signal, dir, proj);
  c.abort();
  await step;
  assert.deepEqual(r.fileHashes, []);
});
