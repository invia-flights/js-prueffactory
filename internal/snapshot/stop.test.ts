import assert from "node:assert/strict";
import { join } from "node:path";
import { truncateSync } from "node:fs";
import { test } from "node:test";

import { AbortedError, take, TooLargeError, type Options } from "./snapshot.ts";
import { exists, tempDir, write } from "./snapshot.testutil.ts";

// What stops a Snapshot: the size limit, the signal of the Run. The Seam A
// tests in internal/cli/snapshot_copy.test.ts show what a user sees.

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

// sparse makes a file of the given length that costs no time to create.
function sparse(root: string, rel: string, bytes: number): void {
  write(root, rel, "");
  truncateSync(join(root, rel), bytes);
}

test("a project over maxBytes is refused with its size in GiB, rounded up, before anything is written", async (t) => {
  const root = tempDir(t);
  sparse(root, "a.bin", 12 * MiB);
  const dest = join(tempDir(t), "copy");

  await assert.rejects(
    take(root, dest, { maxBytes: 10 * MiB }),
    (err: unknown) => {
      assert.ok(err instanceof TooLargeError);
      assert.equal(err.bytes, 12 * MiB);
      assert.equal(err.limit, 10 * MiB);
      assert.equal(
        err.message,
        "the project holds 0.012 GiB without node_modules and .git; a Run copies it and accepts at most 0.0098 GiB",
      );
      return true;
    },
  );
  assert.ok(!exists(dest), "a refused project leaves a destination");
});

test("sizes read as GiB with two significant digits, rounded up", async (t) => {
  const root = tempDir(t);
  const refused = async (): Promise<unknown> => {
    try {
      await take(root, join(tempDir(t), "copy"), { maxBytes: 4 * GiB });
    } catch (err) {
      return err;
    }
    return undefined;
  };
  sparse(root, "a.bin", 4 * GiB + 1);
  assert.match(
    String(await refused()),
    /the project holds 4\.1 GiB without node_modules and \.git; a Run copies it and accepts at most 4 GiB$/,
  );
  sparse(root, "a.bin", 43 * GiB);
  assert.match(String(await refused()), /the project holds 43 GiB /);
  sparse(root, "a.bin", 401 * GiB);
  assert.match(String(await refused()), /the project holds 410 GiB /);
});

test("a project of exactly maxBytes is copied; node_modules, .git and an excluded folder do not count", async (t) => {
  const root = tempDir(t);
  sparse(root, "a.bin", 10 * MiB);
  sparse(root, "node_modules/x/big.bin", 50 * MiB);
  sparse(root, "pkg/node_modules/x/big.bin", 50 * MiB);
  sparse(root, ".git/pack", 50 * MiB);
  sparse(root, "vendor/clone/.git/pack", 50 * MiB);
  sparse(root, "reports/r.bin", 50 * MiB);
  const opts: Options = {
    maxBytes: 10 * MiB,
    excludeAbs: [join(root, "reports")],
  };

  const s = await take(root, join(tempDir(t), "copy"), opts);

  assert.equal(s.fileCount, 1);
});

test("a signal that ended before take began rejects it and leaves no destination", async (t) => {
  const root = tempDir(t);
  write(root, "a.txt", "a");
  const dest = join(tempDir(t), "copy");

  await assert.rejects(
    take(root, dest, { signal: AbortSignal.abort() }),
    AbortedError,
  );
  assert.ok(!exists(dest));
});

test("a signal that ends while a big file is copied stops the copy long before it would finish, and removes the copy", async (t) => {
  const root = tempDir(t);
  write(root, "a.txt", "a");
  sparse(root, "big.bin", 1024 * MiB);
  const dest = join(tempDir(t), "copy");
  const stop = new AbortController();
  const timer = setTimeout(() => {
    stop.abort();
  }, 30);
  t.after(() => {
    clearTimeout(timer);
  });
  const began = performance.now();

  await assert.rejects(take(root, dest, { signal: stop.signal }), AbortedError);

  // 1 GiB takes many seconds to copy and hash; the copy stops at the next
  // 8 MiB mark after the signal.
  assert.ok(
    performance.now() - began < 8_000,
    "the copy did not stop at the signal",
  );
  assert.ok(!exists(dest), "a stopped copy leaves its files");
});

test("compare rejects when its signal ends", async (t) => {
  const root = tempDir(t);
  write(root, "a.txt", "a");
  const s = await take(root, join(tempDir(t), "copy"));
  sparse(root, "big.bin", 1024 * MiB);
  const stop = new AbortController();
  const timer = setTimeout(() => {
    stop.abort();
  }, 30);
  t.after(() => {
    clearTimeout(timer);
  });

  await assert.rejects(s.compare(root, { signal: stop.signal }), AbortedError);
});
