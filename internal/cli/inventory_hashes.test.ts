import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: the Inventory's file hashes are part of
// every Report, and no Selection of Checks takes them out. quality.suppressions
// used to write them, so a Run without that Check had none.

interface Hash {
  path: string;
  role: string;
  sha256: string;
}

/** hashesOf is the file hashes of the Inventory in report.json. */
function hashesOf(r: StandInRun): Hash[] {
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { inventory: { file_hashes: Hash[] } };
  return doc.inventory.file_hashes;
}

/** hashTable is the file hash table of report.md, one line per row. */
function hashTable(r: StandInRun): string[] {
  const lines = readFileSync(join(r.reportDir, "report.md"), "utf8").split(
    "\n",
  );
  const head = lines.indexOf("| File | Role | SHA-256 |");
  assert.notEqual(head, -1, "report.md has no file hash table");
  const rows: string[] = [];
  for (const l of lines.slice(head + 2)) {
    if (!l.startsWith("| ")) {
      break;
    }
    rows.push(l);
  }
  return rows;
}

async function runWith(
  t: TestContext,
  original: string,
  selection: string[],
): Promise<StandInRun> {
  const r = await standInRun(t, ["test", original, ...selection]);
  // The Run may end with a Gate (exit code 1); the Report is what counts.
  assert.notEqual(r.reportDir, "", r.stderr);
  return r;
}

test("the Inventory holds the same file hashes whether quality.suppressions is in the Run or not", async (t) => {
  const original = copyProject(t, "suppressions");

  const withCheck = await runWith(t, original, [
    "--only",
    "quality.suppressions",
  ]);
  const without = await runWith(t, original, [
    "--exclude",
    "quality.suppressions",
  ]);
  const secretsOnly = await runWith(t, original, [
    "--only",
    "security.secrets",
  ]);

  const want = hashesOf(withCheck);
  const byPath = new Map(want.map((h) => [h.path, h]));
  assert.equal(
    byPath.get("package.json")?.sha256,
    "8128120a0094d54561c0b233bd2e5a704c11144162333a2de88574d53dc4e6af",
  );
  assert.equal(byPath.get("package.json")?.role, "manifest");
  assert.equal(
    byPath.get("test/app.test.js")?.sha256,
    "4db68dbad53e008b40e4b223342a228a18647f8f4b72e48487fb8027b212840f",
  );
  assert.equal(byPath.get("test/app.test.js")?.role, "test_code");
  assert.ok(
    !byPath.has("test/fixtures/package.json"),
    "a Test data file was hashed",
  );
  assert.deepEqual(hashesOf(without), want, "--exclude quality.suppressions");
  assert.deepEqual(hashesOf(secretsOnly), want, "--only security.secrets");
  assert.ok(
    without.report.checks.every(
      (c) => c.check_id !== "quality.suppressions" || !c.selected,
    ),
    "quality.suppressions ran in the Run that excludes it",
  );
});

test("report.md lists the file hashes of a Run that does not select quality.suppressions", async (t) => {
  const original = copyProject(t, "suppressions");

  const withCheck = await runWith(t, original, [
    "--only",
    "quality.suppressions",
  ]);
  const without = await runWith(t, original, [
    "--exclude",
    "quality.suppressions",
  ]);
  const secretsOnly = await runWith(t, original, [
    "--only",
    "security.secrets",
  ]);

  const want = hashTable(withCheck);
  assert.ok(want.length > 0);
  assert.deepEqual(hashTable(without), want);
  assert.deepEqual(hashTable(secretsOnly), want);
});
