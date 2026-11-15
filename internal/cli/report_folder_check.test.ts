// Seam A with the stand-in docker: the sizes and hashes of the artifacts of a
// real Run are compared in every test run, in the mode of reportcheck that
// fits each --format choice (spec 22, finding M9).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { markdownOnly } from "../../dev/reportcheck/folder.ts";
import { check, checkFiles } from "../../dev/reportcheck/main.ts";
import { tempDir } from "./cli.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// artifactPaths lists the files below the artifacts folder, from the report
// folder.
function artifactPaths(dir: string): string[] {
  return readdirSync(join(dir, "artifacts"), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

test(
  "the check passes on the folder of a Run with both formats and fails after one byte of one artifact changed",
  { timeout: 300_000 },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");

    const r = await standInRun(t, [
      "benchmark",
      original,
      "--format",
      "json,markdown",
    ]);

    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(check(r.reportDir), []);
    const path = artifactPaths(r.reportDir).find((p) => statSync(p).size > 0);
    assert.ok(path, "the Run wrote no artifact with content");
    const data = readFileSync(path);
    data[0] = (data[0] ?? 0) ^ 1;
    writeFileSync(path, data);

    const problems = check(r.reportDir);
    assert.equal(problems.length, 1, problems.join("\n"));
    const rel = path.slice(r.reportDir.length + 1);
    assert.ok(
      problems[0]?.startsWith(`${rel} has the SHA-256 `),
      problems.join("\n"),
    );
  },
);

test(
  "each --format choice has a mode that passes on its folder",
  { timeout: 300_000 },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    for (const format of ["json", "markdown"]) {
      const out = join(tempDir(t), "out");

      const r = await standInRun(t, [
        "test",
        original,
        "--format",
        format,
        "--output-dir",
        out,
      ]);

      assert.equal(r.code, 0, `${format}: ${r.stderr}`);
      if (format === "json") {
        assert.deepEqual(checkFiles(out, false), [], format);
        assert.notDeepEqual(markdownOnly(out), [], "report.json is there");
      } else {
        assert.deepEqual(markdownOnly(out), [], format);
        assert.notDeepEqual(check(out), [], "report.json is missing");
      }
    }
  },
);
