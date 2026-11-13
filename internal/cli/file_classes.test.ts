// Seam A with the stand-in docker: the File classes in the Inventory of the
// Report follow the role of a folder (spec 19, ticket 02, finding G13). Every
// file has its own number of lines, so the lines of a class in
// `inventory.size` say which files the class holds.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

/** linesOf is a file text of n lines. */
function linesOf(n: number): string {
  return "// line\n".repeat(n);
}

function project(t: TestContext, files: Record<string, string>): string {
  const dir = join(tempDir(t), "demo");
  mkdirSync(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** classLines are the lines per File class of the Report's Inventory. */
function classLines(r: StandInRun): Record<string, number> {
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as {
    inventory: { size: { group: string; name: string; lines: number }[] };
  };
  const out: Record<string, number> = {};
  for (const s of doc.inventory.size) {
    if (s.group === "file_class") out[s.name] = s.lines;
  }
  return out;
}

test("Test/ and Docs/ are classed like test/ and docs/, dist/ in the package's folder is Build output and src/build/ is Source code", async (t) => {
  const dir = project(t, {
    "package.json": '{"name":"app"}\n',
    "Test/a.test.js": linesOf(2),
    "Docs/guide.md": linesOf(3),
    "dist/bundle.js": linesOf(5),
    "src/build/x.js": linesOf(7),
    "src/esm/package.json": '{"type":"module"}\n',
    "src/esm/util.js": linesOf(11),
    "lib/x.min.mjs": linesOf(13),
  });

  const r = await standInRun(t, ["test", "--only", "quality.size", dir]);

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(classLines(r), {
    // package.json (1), src/build/x.js (7), the marker (1), util.js (11)
    source: 1 + 7 + 1 + 11,
    test_code: 2,
    build_output: 5 + 13,
    documentation: 3,
  });
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { contexts: { kind: string; path: string }[] };
  assert.deepEqual(
    doc.contexts.filter((c) => c.kind === "package").map((c) => c.path),
    ["."],
    "the marker src/esm/package.json is no package",
  );
});
