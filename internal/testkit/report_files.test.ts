import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { tempDir, writeFiles } from "./fs.testutil.ts";
import { assertValuesInNoReportFile } from "./report_files.testutil.ts";

function folder(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t);
  writeFiles(dir, files);
  return dir;
}

const clean = { "report.json": "{}", "report.md": "# a report\n" };

test("a report folder without the values passes and its files are counted", (t) => {
  const dir = folder(t, { ...clean, "logs/deep/run.log": "nothing here\n" });
  assert.equal(assertValuesInNoReportFile(dir, ["sk_prod_00ff11ee"]), 3);
});

const holders: Record<string, Record<string, string>> = {
  "a file of the top folder": {
    ...clean,
    "report.md": "token sk_prod_00ff11ee in a note\n",
  },
  "a file of a nested folder": {
    ...clean,
    "logs/deep/run.log": "npm http fetch sk_prod_00ff11ee\n",
  },
};
for (const [name, files] of Object.entries(holders)) {
  test(`a value in ${name} fails the assertion and names the file`, (t) => {
    const dir = folder(t, files);
    assert.throws(
      () => assertValuesInNoReportFile(dir, ["unrelated", "sk_prod_00ff11ee"]),
      (e: Error) => e.message.includes("holds sk_prod_00ff"),
    );
  });
}

test("a value in a binary file is found", (t) => {
  const dir = folder(t, clean);
  writeFiles(dir, { "blob.bin": "ÿþsk_prod_00ff11ee\u0000" });
  assert.throws(() => assertValuesInNoReportFile(dir, ["sk_prod_00ff11ee"]));
});

test("a report folder with fewer than two files fails: the Run wrote no Report", (t) => {
  const dir = folder(t, { "report.json": "{}" });
  assert.throws(
    () => assertValuesInNoReportFile(dir, ["sk_prod_00ff11ee"]),
    /only 1 file\(s\)/,
  );
});
