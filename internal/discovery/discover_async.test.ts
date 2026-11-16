// discoverAsync is discover that gives the event loop a turn and ends when the
// Run's signal ends (spec 15, ticket 09). It must give the same Project. How
// fast it reacts to an interrupt is tested at Seam A, in
// internal/cli/interruptible_discovery.test.ts.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { tempFolder, writeFiles } from "./discovery.testutil.ts";
import { discover, discoverAsync } from "./discovery.ts";

const projects = resolve(
  import.meta.dirname,
  "..",
  "..",
  "testdata",
  "projects",
);

test("discoverAsync gives the Project that discover gives, for every test project", async () => {
  const names = readdirSync(projects, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  assert.ok(names.length > 50, "the test projects are there");
  const signal = new AbortController().signal;

  for (const name of names) {
    const root = join(projects, name);
    assert.deepEqual(await discoverAsync(root, signal), discover(root), name);
  }
});

test("discoverAsync of a signal that has ended rejects with context canceled", async () => {
  const root = tempFolder();
  writeFiles(root, { "package.json": '{"name":"demo"}' });
  const ctl = new AbortController();
  ctl.abort();

  await assert.rejects(discoverAsync(root, ctl.signal), {
    message: "context canceled",
  });
});

test("discoverAsync fails for an unreadable folder with the text discover gives", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root reads every folder");
    return;
  }
  const root = tempFolder();
  mkdirSync(join(root, "locked"), { mode: 0o000 });
  try {
    await assert.rejects(discoverAsync(root, new AbortController().signal), {
      message: `discovery: open ${join(root, "locked")}: permission denied`,
    });
  } finally {
    chmodSync(join(root, "locked"), 0o755);
  }
});
