// Spec 25, ticket 08 (finding Q14): quality.clones, quality.unused and
// quality.size read one list of JavaScript and TypeScript extensions. A
// project with one file of each extension, and some files of other kinds,
// shows which files each of the three looks at.
import assert from "node:assert/strict";
import { test } from "node:test";

import { isCloneCandidate } from "../checks/clones.ts";
import { isScannableSource } from "../checks/quality_unused.ts";
import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { lintReport } from "./lint.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const code = [
  ".js",
  ".cjs",
  ".mjs",
  ".jsx",
  ".ts",
  ".cts",
  ".mts",
  ".tsx",
] as const;
const other = [".json", ".md", ".py", ".d.ts.map", ".sh", ".css", ".vue"];

test("clones, unused and size look at the same eight extensions", async (t) => {
  const dir = tempDir(t);
  const files: Record<string, string> = {
    "package.json": '{"name":"ext","version":"1.0.0","private":true}\n',
  };
  for (const e of [...code, ...other]) {
    files[`src/file${e}`] = "export const a = 1;\nexport const b = 2;\n";
  }
  writeFiles(dir, files);

  for (const e of code) {
    assert.equal(isCloneCandidate(`src/file${e}`), true, `clones ${e}`);
    assert.equal(isScannableSource(`src/file${e}`), true, `unused ${e}`);
  }
  for (const e of other) {
    assert.equal(isCloneCandidate(`src/file${e}`), false, `clones ${e}`);
    assert.equal(isScannableSource(`src/file${e}`), false, `unused ${e}`);
  }

  const r = await standInRun(t, ["test", dir, "--only", "quality.size"]);
  const largest = lintReport(r)
    .metrics.filter(
      (m) =>
        m.check_id === "quality.size" && m.name.startsWith("largest_file:"),
    )
    .map((m) => m.name.slice("largest_file:".length))
    .sort();
  assert.deepEqual(
    largest,
    code.map((e) => `src/file${e}`).sort(),
    "the largest files are the files of the eight extensions",
  );
});
