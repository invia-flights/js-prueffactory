import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: which JSON files may hold comments and
// trailing commas (spec 18, P2). One table maps file names to what the reader
// of the file accepts; artifacts.structured judges a file by that table.

const pkg = '{"name":"x","version":"1.0.0","private":true}\n';

interface RawFinding {
  rule_id: string | null;
  gate: boolean;
  severity: string;
  message: string;
  locations: { path: string; start: { line: number; column: number } | null }[];
}

/** structuredRun runs only artifacts.structured on a project of these files. */
async function structuredRun(
  t: TestContext,
  files: Record<string, string>,
): Promise<StandInRun> {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": pkg, ...files });
  return standInRun(t, ["test", dir, "--only", "artifacts.structured"]);
}

function structuredFindings(r: StandInRun): RawFinding[] {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { findings: (RawFinding & { check_id: string })[] };
  return raw.findings.filter((f) => f.check_id === "artifacts.structured");
}

function findingFor(r: StandInRun, path: string): RawFinding {
  const f = structuredFindings(r).find((x) => x.locations[0]?.path === path);
  assert.ok(
    f,
    `no Finding for ${path}: ${JSON.stringify(structuredFindings(r))}`,
  );
  return f;
}

function pathsWithFindings(r: StandInRun): string[] {
  return structuredFindings(r).map((f) => f.locations[0]?.path ?? "");
}

test("a // comment in .mocharc.json is no Finding and the Run exits 0", async (t) => {
  const r = await structuredRun(t, {
    ".mocharc.json":
      '{\n  // Mocha removes comments from this file\n  "spec": "test/**/*.js"\n}\n',
  });
  assert.deepEqual(pathsWithFindings(r), [], r.stderr);
  assert.equal(r.code, 0, r.stderr);
});

// One file per entry of the group "comments and trailing commas", each with a
// comment and a trailing comma.
const commented =
  '{\n  // a comment\n  "a": [1, 2,],\n  "b": { "c": 1, }, /* another */\n}\n';

test("comments and trailing commas are no Finding in the files of the tools that read them", async (t) => {
  const paths = [
    "tsconfig/base.json",
    "shared/options.json",
    ".vscode/sub/x.json",
    ".devcontainer/features/x.json",
    ".devcontainer.json",
    "deno.json",
    "turbo.json",
    "typedoc.json",
    "api-extractor.json",
    ".swcrc",
    "babel.config.json",
    ".babelrc",
    ".babelrc.json",
    "renovate.json",
    ".renovaterc.json",
  ];
  const files = Object.fromEntries(
    paths.map((p) => [
      p,
      // A .json file with a top-level compilerOptions key, under any name.
      p === "shared/options.json" || p === "tsconfig/base.json"
        ? '{\n  // base options\n  "compilerOptions": { "strict": true, },\n}\n'
        : commented,
    ]),
  );
  const r = await structuredRun(t, files);
  assert.deepEqual(pathsWithFindings(r), [], r.stderr);
  assert.equal(r.code, 0, r.stderr);
});

test("a JSON file with another top-level key stays strict whatever its folder", async (t) => {
  const r = await structuredRun(t, {
    "shared/options.json": '{\n  // not a TypeScript file\n  "other": 1\n}\n',
    "shared/nested.json":
      '{\n  "options": { "compilerOptions": {} }, // only nested\n}\n',
  });
  assert.deepEqual(pathsWithFindings(r).sort(), [
    "shared/nested.json",
    "shared/options.json",
  ]);
});

test("comments are no Finding in the files whose reader strips comments only", async (t) => {
  const withComment = '{\n  // a comment\n  "a": 1 /* inline */\n}\n';
  const r = await structuredRun(t, {
    ".mocharc.json": withComment,
    ".eslintrc.json": withComment,
    "biome.json": withComment,
  });
  assert.deepEqual(pathsWithFindings(r), [], r.stderr);
  assert.equal(r.code, 0, r.stderr);
});

test("a trailing comma keeps the Gate in a file whose reader strips comments only, and the message says so", async (t) => {
  const withComma = '{\n  // a comment\n  "a": [1, 2,]\n}\n';
  const r = await structuredRun(t, {
    ".mocharc.json": withComma,
    ".eslintrc.json": withComma,
    "biome.json": withComma,
  });
  for (const p of [".mocharc.json", ".eslintrc.json", "biome.json"]) {
    const f = findingFor(r, p);
    assert.deepEqual([f.rule_id, f.gate], ["invalid-json", true], p);
    assert.match(f.message, /may hold comments/, p);
    assert.match(f.message, /trailing comma is not allowed/, p);
    assert.deepEqual(f.locations[0]?.start, { line: 3, column: 14 }, p);
  }
  assert.equal(r.code, 1, r.stderr);
});

test("a file of the comments-only group that is broken for another reason does not blame the trailing comma", async (t) => {
  const r = await structuredRun(t, {
    ".mocharc.json": '{\n  // a comment\n  "a": \n}\n',
  });
  const f = findingFor(r, ".mocharc.json");
  assert.equal(f.gate, true);
  assert.doesNotMatch(f.message, /trailing comma/);
});

test("package.json, a lockfile and a data file under the Source code keep the Gate for a comment", async (t) => {
  const withComment = '{\n  // a comment\n  "a": 1\n}\n';
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json":
      '{\n  // a comment\n  "name": "x",\n  "version": "1.0.0",\n  "private": true\n}\n',
    "package-lock.json": withComment,
    "npm-shrinkwrap.json": withComment,
    "src/data.json": withComment,
  });
  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    "artifacts.structured",
  ]);
  const found = structuredFindings(r);
  assert.deepEqual(found.map((f) => f.locations[0]?.path).sort(), [
    "npm-shrinkwrap.json",
    "package-lock.json",
    "package.json",
    "src/data.json",
  ]);
  for (const f of found) {
    assert.deepEqual([f.rule_id, f.gate], ["invalid-json", true]);
    assert.deepEqual(f.locations[0]?.start, { line: 2, column: 3 });
  }
});

test("a package.json with a compilerOptions key stays strict", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json":
      '{\n  // a comment\n  "compilerOptions": {},\n  "name": "x"\n}\n',
  });
  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    "artifacts.structured",
  ]);
  assert.deepEqual(pathsWithFindings(r), ["package.json"]);
});

test("a file of the table that is broken beyond comments and commas keeps its Finding with line and column", async (t) => {
  const r = await structuredRun(t, {
    "tsconfig/base.json": '{\n  // a comment\n  "compilerOptions": {\n',
    "turbo.json": '{\n  "a": 1, // note\n  "b": 1 "c": 2,\n}\n',
    "test/fixtures/.babelrc.json": '{ // note\n  "a": ,\n}\n',
    "docs/.vscode/settings.json": '{ // note\n  "a": ,\n}\n',
  });
  const broken = findingFor(r, "turbo.json");
  assert.deepEqual(
    [broken.rule_id, broken.gate, broken.severity, broken.locations[0]?.start],
    ["invalid-json", true, "error", { line: 3, column: 10 }],
  );
  const open = findingFor(r, "tsconfig/base.json");
  assert.deepEqual([open.rule_id, open.gate], ["invalid-json", true]);

  const inTestData = findingFor(r, "test/fixtures/.babelrc.json");
  assert.deepEqual([inTestData.gate, inTestData.severity], [false, "note"]);
  const inDocumentation = findingFor(r, "docs/.vscode/settings.json");
  assert.deepEqual(
    [inDocumentation.gate, inDocumentation.severity],
    [false, "error"],
  );
  assert.match(inDocumentation.message, /Documentation/);
});
