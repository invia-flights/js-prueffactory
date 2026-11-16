// Three kinds of test files, three scripts of package.json: `npm test` runs
// the fast ones, `npm run test:docker` the Docker ones and `npm run
// test:toolset` the ones that need the pinned toolset packages. A file runs in
// exactly one of them. The test expands the globs of the scripts, as `node
// --test` does, over a folder of made-up test file names.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir, writeFiles } from "../../internal/testkit/fs.testutil.ts";

const scripts = (
  JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { scripts: Record<string, string> }
).scripts;

/** patternsOf lists the quoted globs of a script. */
function patternsOf(script: string): string[] {
  const found: string[] = [];
  for (const command of (scripts[script] ?? "").split(/;|\|\||&&/)) {
    // A glob stands alone; `--test-coverage-exclude='**/*.test.ts'` does not.
    for (const m of command.matchAll(/(?:^|\s)'([^']+)'/g)) {
      found.push(m[1] ?? "");
    }
  }
  return found;
}

const names = [
  "internal/x/a.test.ts",
  "internal/x/b.docker.test.ts",
  "internal/x/c.serial.docker.test.ts",
  "internal/x/d.toolset.test.ts",
  "internal/x/deep/e.toolset.test.ts",
  "dev/y/f.test.ts",
  "dev/y/g.toolset.test.ts",
  "cmd/z/h.docker.test.ts",
];

/** picked lists the made-up files that a script's globs match. */
function picked(t: { after(fn: () => void): void }, script: string): string[] {
  const root = tempDir(t);
  writeFiles(
    root,
    Object.fromEntries(names.map((n) => [n, "// a made-up test file\n"])),
  );
  const patterns = patternsOf(script);
  assert.notDeepEqual(patterns, [], `${script} names no test file glob`);
  return [...new Set(globSync(patterns, { cwd: root }))]
    .map((p) => p.split("\\").join("/"))
    .sort();
}

test("npm test runs the fast files and neither the Docker nor the toolset ones", (t) => {
  assert.deepEqual(picked(t, "test"), [
    "dev/y/f.test.ts",
    "internal/x/a.test.ts",
  ]);
});

test("npm run test:coverage picks the same files as npm test", (t) => {
  assert.deepEqual(picked(t, "test:coverage"), picked(t, "test"));
});

test("npm run test:docker runs the Docker files, the serial ones in a pass of their own", (t) => {
  assert.deepEqual(picked(t, "test:docker"), [
    "cmd/z/h.docker.test.ts",
    "internal/x/b.docker.test.ts",
    "internal/x/c.serial.docker.test.ts",
  ]);
});

test("npm run test:toolset runs the toolset files only", (t) => {
  assert.deepEqual(picked(t, "test:toolset"), [
    "dev/y/g.toolset.test.ts",
    "internal/x/d.toolset.test.ts",
    "internal/x/deep/e.toolset.test.ts",
  ]);
});

test("every *.toolset.test.ts file of the repository is picked by test:toolset and by nothing else", () => {
  const root = join(import.meta.dirname, "..", "..");
  const tests = globSync(
    ["bin", "cmd", "dev", "internal"].map((d) => `${d}/**/*.test.ts`),
    { cwd: root },
  );
  const toolset = tests.filter((f) => f.endsWith(".toolset.test.ts"));
  const inScript = new Set(globSync(patternsOf("test:toolset"), { cwd: root }));
  assert.deepEqual([...inScript].sort(), toolset.sort());
  for (const script of ["test", "test:coverage", "test:docker"]) {
    const other = new Set(globSync(patternsOf(script), { cwd: root }));
    assert.deepEqual(
      toolset.filter((f) => other.has(f)),
      [],
      `${script} must not pick toolset files`,
    );
  }
});
