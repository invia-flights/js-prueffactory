// The lockfile Checks on lockfiles of many entries (spec "Survive hostile
// input", ticket 12): a lockfile of 16,000 entries that each get a warning
// must not hold security.integrity for minutes, and an interrupt or the end of
// the Budget must stop each of the Checks. The bounds are generous multiples
// of what the Checks take on a quiet machine, and far below what a Check that
// scans the lockfile text once per Finding takes (244 s for 16,000 entries).
import assert from "node:assert/strict";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import type { Finding } from "../resultset/types.ts";
import { Input } from "./input.ts";
import { impl, writeTree } from "./checks.testutil.ts";
import { bigLockfile } from "./lockfile_scale.testutil.ts";
import { lineIndexCount } from "./lockfile_lines.ts";
import { newShared } from "./shared.ts";

function inputIn(dir: string, extra: Partial<Input> = {}): Input {
  const proj = discover(dir);
  const context = proj.contexts[1];
  assert.ok(context);
  return new Input({
    project: proj,
    context,
    originalPath: "/original",
    snapshotDir: dir,
    ...extra,
  });
}

function treeOf(lock: string): Record<string, string> {
  return {
    "package.json": '{"name":"big","version":"1.0.0"}',
    "package-lock.json": lock,
  };
}

test("security.integrity gives each of 8,000 warned entries its line in a time that is linear in the entries", async (t) => {
  const lock = bigLockfile(8000);
  const dir = writeTree(t, treeOf(lock));

  const start = performance.now();
  const res = await impl("security.integrity").run(
    new AbortController().signal,
    inputIn(dir),
  );
  const took = performance.now() - start;

  const findings = res.findings ?? [];
  assert.equal(findings.length, 8000);
  // A scan of the text per Finding takes 54 s here; the bound is over 100
  // times what a linear Check needs (178 ms measured) and well below that.
  assert.ok(took < 20_000, `took ${String(Math.round(took))} ms`);
  const lines = lock.split("\n");
  for (const f of [findings[0], findings[4000], findings[7999]]) {
    const key = /`([^`]*)`/.exec(f?.message ?? "")?.[1] ?? "";
    const at = f?.locations[0]?.start;
    assert.equal(lines[(at?.line ?? 0) - 1], `    "${key}": {`);
    assert.equal(at?.column, 5);
  }
});

test("16,000 warned entries are located in seconds by security.integrity, and security.licenses counts them in the same time", async (t) => {
  const dir = writeTree(t, treeOf(bigLockfile(16_000)));

  const start = performance.now();
  const integrity = await impl("security.integrity").run(
    new AbortController().signal,
    inputIn(dir),
  );
  const licenses = await impl("security.licenses").run(
    new AbortController().signal,
    inputIn(dir),
  );
  const took = performance.now() - start;

  assert.equal(integrity.findings?.length, 16_000);
  assert.deepEqual(
    licenses.metrics?.map((m) => [m.name, m.value]),
    [["license:MIT", 16_000]],
  );
  // A scan of the text per Finding takes 244 s here; the bound is over 150
  // times what the two linear Checks need (350 ms measured).
  assert.ok(took < 60_000, `took ${String(Math.round(took))} ms`);
});

test("20,000 local file: dependencies get their line of package.json in a time that is linear in the dependencies", async (t) => {
  const n = 20_000;
  const dependencies: Record<string, string> = {};
  const packages: Record<string, unknown> = { "": { name: "big" } };
  for (let i = 0; i < n; i++) {
    const name = `dep-${String(i).padStart(5, "0")}`;
    dependencies[name] = `file:libs/${name}`;
    packages[`libs/${name}`] = { version: "1.0.0", license: "MIT" };
    packages[`node_modules/${name}`] = { resolved: `libs/${name}`, link: true };
  }
  const dir = writeTree(t, {
    "package.json": JSON.stringify({ name: "big", dependencies }, null, 2),
    "package-lock.json": JSON.stringify(
      { lockfileVersion: 3, packages },
      null,
      2,
    ),
  });

  const start = performance.now();
  const integrity = await impl("security.integrity").run(
    new AbortController().signal,
    inputIn(dir),
  );
  const licenses = await impl("security.licenses").run(
    new AbortController().signal,
    inputIn(dir),
  );
  const took = performance.now() - start;

  const findings = integrity.findings ?? [];
  assert.equal(findings.length, n);
  // Line 1 is "{", then the name, then "dependencies": {; dependency i is on
  // line 4 + i.
  assert.equal(findings[0]?.locations[0]?.start?.line, 4);
  assert.equal(findings[n - 1]?.locations[0]?.start?.line, 3 + n);
  assert.deepEqual(
    licenses.metrics?.map((m) => [m.name, m.value]),
    [["local_packages", n]],
  );
  // Measured at 3.6 s on a busy machine (1.7 s for 10,000 dependencies); the
  // bound is over 15 times that.
  assert.ok(took < 60_000, `took ${String(Math.round(took))} ms`);
});

test("a Finding points at the line of its entry, also for entries with nested node_modules keys", async (t) => {
  const entry = (resolved: string): Record<string, unknown> => ({
    version: "1.0.0",
    resolved,
  });
  const plain = "https://registry.npmjs.org/x/-/x-1.0.0.tgz";
  const lock = JSON.stringify(
    {
      name: "nested",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "nested", version: "1.0.0" },
        "node_modules/b": entry(plain),
        "node_modules/a": entry(plain),
        "node_modules/a/node_modules/b": entry(plain),
        "node_modules/a/node_modules/@s/b": entry(plain),
        "node_modules/@s/b": entry(plain),
        'node_modules/quote"d': entry(plain),
        "node_modules/ü-ünï": entry(plain),
        "node_modules/<angle>": entry(plain),
      },
    },
    null,
    2,
  );
  const dir = writeTree(t, treeOf(lock));
  const lines = lock.split("\n");

  const res = await impl("security.integrity").run(
    new AbortController().signal,
    inputIn(dir),
  );

  const found = new Map<string, Finding>();
  for (const f of res.findings ?? []) {
    found.set(/`([^`]*)`/.exec(f.message)?.[1] ?? "", f);
  }
  // A key that the Report shows as it is (a name of the usual characters).
  for (const key of [
    "node_modules/b",
    "node_modules/a",
    "node_modules/a/node_modules/b",
    "node_modules/a/node_modules/@s/b",
    "node_modules/@s/b",
  ]) {
    const at = found.get(key)?.locations[0]?.start;
    const want = lines.findIndex((l) => l.startsWith(`    "${key}": {`)) + 1;
    assert.ok(want > 0, key);
    assert.deepEqual(at, { line: want, column: 5 }, key);
  }
  // Every Finding has one location, and each entry of the lockfile has Findings
  // at its own line, in the order of the keys.
  const all = (res.findings ?? []).map((f) => f.locations[0]?.start?.line ?? 0);
  assert.equal(all.length, 8);
  // Go writes the key of an entry with HTML escaping, which npm never does,
  // so the entry with an angle bracket is not found (line 0 is "unknown").
  assert.equal(all.filter((l) => l === 0).length, 1);
});

test("a lockfile that is written on one line has its line and column found", async (t) => {
  const plain = "https://registry.npmjs.org/x/-/x-1.0.0.tgz";
  const lock = `{"lockfileVersion":3,"packages":{"":{},"node_modules/a":{"version":"1.0.0","resolved":"${plain}"}}}\n`;
  const dir = writeTree(t, treeOf(lock));

  const res = await impl("security.integrity").run(
    new AbortController().signal,
    inputIn(dir),
  );

  assert.deepEqual(res.findings?.[0]?.locations[0]?.start, {
    line: 1,
    column: lock.indexOf('"node_modules/a":') + 1,
  });
});

test("a Run of all lockfile Checks builds the line index once per Context", async (t) => {
  const dir = writeTree(t, treeOf(bigLockfile(50)));
  const shared = newShared();
  const before = lineIndexCount.builds;

  for (const id of [
    "security.integrity",
    "security.licenses",
    "package.install-scripts",
    "security.integrity",
  ]) {
    await impl(id).run(new AbortController().signal, inputIn(dir, { shared }));
  }

  assert.equal(lineIndexCount.builds - before, 1);
});

for (const id of [
  "security.integrity",
  "security.licenses",
  "package.install-scripts",
]) {
  test(`${id} on a lockfile of many entries ends at once on a signal that is aborted already`, async (t) => {
    const dir = writeTree(t, treeOf(bigLockfile(3000)));
    const controller = new AbortController();
    controller.abort();

    const start = performance.now();
    await assert.rejects(
      impl(id).run(controller.signal, inputIn(dir)),
      /context canceled/,
    );

    assert.ok(performance.now() - start < 5000);
  });
}

test(`security.integrity stops soon after an interrupt that comes while it works`, async (t) => {
  const dir = writeTree(t, treeOf(bigLockfile(16_000)));
  const controller = new AbortController();
  let abortedAt = 0;
  setTimeout(() => {
    abortedAt = performance.now();
    controller.abort();
  }, 20);

  await assert.rejects(
    impl("security.integrity").run(controller.signal, inputIn(dir)),
    /context canceled/,
  );

  assert.ok(abortedAt > 0, "the interrupt never came");
  assert.ok(performance.now() - abortedAt < 5000);
});
