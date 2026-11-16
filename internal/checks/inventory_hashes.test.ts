// The Inventory step's file hashes: what gets a hash, what is left out and what
// the Limitations say (spec 25). The whole-Run proof that no
// Selection takes them out is internal/cli/inventory_hashes.test.ts.
import assert from "node:assert/strict";
import { chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { writeTree } from "./checks.testutil.ts";
import { inventoryFileHashes } from "./inventory_hashes.ts";
import { maxProjectFileBytes } from "./readcap.ts";

const signal = (): AbortSignal => new AbortController().signal;

test("a file with a role gets a hash and the rest of the project gets none", async (t) => {
  const dir = writeTree(t, {
    "package.json": '{"name":"x"}',
    "src/app.js": "export {};\n",
    "test/app.test.js": "// test\n",
    "eslint.config.js": "export default [];\n",
    "test/fixtures/package.json": "{}",
    "dist/bundle.js": "x\n",
    "README.md": "text\n",
  });

  const got = await inventoryFileHashes(signal(), discover(dir), dir);

  assert.deepEqual(
    got.hashes.map((h) => [h.path, h.role]),
    [
      ["eslint.config.js", "lint_config"],
      ["package.json", "manifest"],
      ["test/app.test.js", "test_code"],
    ],
  );
  assert.deepEqual(got.limitations, []);
});

test("a symbolic link gets no hash", async (t) => {
  const dir = writeTree(t, { "package.json": "{}" });
  const outside = writeTree(t, { "package.json": '{"outside":true}' });
  symlinkSync(join(outside, "package.json"), join(dir, "tsconfig.json"));

  const got = await inventoryFileHashes(signal(), discover(dir), dir);

  assert.deepEqual(
    got.hashes.map((h) => h.path),
    ["package.json"],
  );
});

test("a file over the size limit is named in a Limitation and gets no hash", async (t) => {
  const dir = writeTree(t, {
    "package.json": '{"name":"x"}',
    "package-lock.json": " ".repeat(maxProjectFileBytes + 1),
  });

  const got = await inventoryFileHashes(signal(), discover(dir), dir);

  assert.deepEqual(
    got.hashes.map((h) => h.path),
    ["package.json"],
  );
  assert.deepEqual(got.limitations, [
    {
      reason_code: "files_too_large_to_read",
      message:
        "1 file(s) are over 16 MiB and got no hash in the Inventory: package-lock.json",
      check_id: null,
      path: null,
    },
  ]);
});

test("a file that cannot be read is named in a Limitation and gets no hash", async (t) => {
  const dir = writeTree(t, {
    "package.json": '{"name":"x"}',
    "tsconfig.json": "{}",
  });
  const file = join(dir, "tsconfig.json");
  chmodSync(file, 0);
  try {
    const got = await inventoryFileHashes(signal(), discover(dir), dir);

    assert.deepEqual(
      got.hashes.map((h) => h.path),
      ["package.json"],
    );
    assert.deepEqual(got.limitations, [
      {
        reason_code: "read_failed",
        message:
          "1 file(s) could not be read and got no hash in the Inventory: tsconfig.json",
        check_id: null,
        path: null,
      },
    ]);
  } finally {
    chmodSync(file, 0o644);
  }
});

test("a signal that has ended stops the step", async (t) => {
  const dir = writeTree(t, { "package.json": "{}" });
  const ended = AbortSignal.abort();

  await assert.rejects(inventoryFileHashes(ended, discover(dir), dir));
});

test("the step gives the event loop a turn, so a signal that ends in the middle of it stops it", async (t) => {
  const files: Record<string, string> = { "package.json": "{}" };
  for (let i = 0; i < 12; i++) {
    files[`test/a${String(i)}.test.js`] = "// test\n";
  }
  const dir = writeTree(t, files);
  const project = discover(dir);
  // Every look at the clock finds 60 ms more gone than the turn of the pace
  // (50 ms), so the loop gives a turn at each file: a step that never does
  // would finish before the callback below runs.
  let now = 0;
  t.mock.method(performance, "now", () => (now += 60));
  const ending = new AbortController();
  setImmediate(() => {
    ending.abort();
  });

  await assert.rejects(inventoryFileHashes(ending.signal, project, dir));
});

test("a project without such files has no hashes and no Limitation", async (t) => {
  const dir = writeTree(t, { "README.md": "text\n" });
  const got = await inventoryFileHashes(signal(), discover(dir), dir);
  assert.deepEqual(got, { hashes: [], limitations: [] });
});
