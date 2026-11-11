// A test that makes a temporary folder with Node's own functions leaves it
// behind. One test file once left 1,092 folders on a maintainer's machine.
// Every test module takes its folders from the test kit, which removes them
// when the test ends.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceFolders = ["bin", "cmd", "dev", "internal"];
// The test kit is the one module that may call them; this file names them.
const allowed = new Set([
  join("internal", "testkit", "fs.testutil.ts"),
  join("internal", "testkit", "temp_folders.test.ts"),
]);
const direct = /\b(?:mkdtemp|mkdtempSync|tmpdir)\b/;

function testFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "testdata") {
        found.push(...testFiles(path));
      }
    } else if (/\.test(?:util)?\.ts$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

test("no test file calls the temporary-folder functions of Node directly", () => {
  const files = sourceFolders
    .flatMap((f) => testFiles(join(root, f)))
    .map((p) => relative(root, p))
    .filter((p) => !allowed.has(p));
  assert.ok(
    files.length > 100,
    `found only ${String(files.length)} test files`,
  );
  const offenders = files.filter((p) =>
    direct.test(readFileSync(join(root, p), "utf8")),
  );
  assert.deepEqual(
    offenders.map((p) => p.split(sep).join("/")),
    [],
    "take the folder from tempDir of internal/testkit/fs.testutil.ts instead",
  );
});
