import assert from "node:assert/strict";
import { test } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import {
  findingFor,
  pathsWithFindings,
  pkg,
  structuredFindings,
  structuredRun,
} from "./structured_run.testutil.ts";

// Seam A with the stand-in docker (spec 18, ticket 04, finding P2): a file
// that ends in .jsonc is a target of artifacts.structured, and the commented
// config file of a tool the table does not know is a warning, not a Gate.

const commented =
  '{\n  // a comment\n  "a": [1, 2,],\n  "b": { "c": 1, }, /* another */\n}\n';

test("a broken .jsonc file is a Gate with line and column, and a commented one is no Finding", async (t) => {
  const r = await structuredRun(t, {
    "settings.jsonc": '{\n  // a comment\n  "a": {\n    "b": 1,\n',
    "ok.jsonc": commented,
    "nested/dir/also-ok.jsonc": commented,
    "biome.jsonc": commented,
    ".mocharc.jsonc":
      '{\n  // Mocha removes comments\n  "spec": "x" /* y */\n}\n',
  });
  assert.deepEqual(pathsWithFindings(r), ["settings.jsonc"], r.stderr);
  const f = findingFor(r, "settings.jsonc");
  assert.deepEqual(
    [f.rule_id, f.gate, f.severity, f.locations[0]?.start],
    ["invalid-json", true, "error", { line: 5, column: 1 }],
  );
  assert.equal(r.code, 1, r.stderr);
});

test("biome.jsonc and .mocharc.jsonc follow their entries of the table for a trailing comma", async (t) => {
  const withComma = '{\n  // a comment\n  "a": [1, 2,]\n}\n';
  const r = await structuredRun(t, {
    "biome.jsonc": withComma,
    ".mocharc.jsonc": withComma,
  });
  // Biome accepts trailing commas in biome.jsonc, Mocha strips comments only.
  assert.deepEqual(pathsWithFindings(r), [".mocharc.jsonc"], r.stderr);
  assert.match(findingFor(r, ".mocharc.jsonc").message, /trailing comma/);
});

test("the file counts of artifacts.structured include .jsonc files", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": pkg,
    // One byte over the read cap of 16 MiB: the Check names it, as it names
    // a .json file of that size.
    "data/huge.jsonc": " ".repeat((16 << 20) + 1),
  });
  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    "artifacts.structured",
  ]);
  const named = r.report.limitations.filter(
    (l) =>
      l.check_id === "artifacts.structured" &&
      l.reason_code === "files_too_large_to_read",
  );
  assert.equal(named.length, 1, JSON.stringify(r.report.limitations));
  assert.match(named[0]?.message ?? "", /data\/huge\.jsonc/);
});

const commentedConfig = '{\n  // not strict JSON\n  "a": 1\n}\n';

test("a commented config file of an unknown tool is a warning without a Gate", async (t) => {
  const files = {
    ".toolrc.json": commentedConfig, // the name starts with a dot
    "config/toolrc.json": commentedConfig, // the name ends in rc.json
    "config/extra.config.json": commentedConfig, // the name ends in .config.json
    "app/.tools/settings.json": commentedConfig, // a folder starts with a dot
  };
  const r = await structuredRun(t, files);
  assert.deepEqual(pathsWithFindings(r).sort(), Object.keys(files).sort());
  for (const p of Object.keys(files)) {
    const f = findingFor(r, p);
    assert.deepEqual(
      [f.rule_id, f.gate, f.severity, f.locations[0]?.start],
      ["json-with-comments", false, "warning", { line: 2, column: 3 }],
      p,
    );
    assert.match(f.message, /valid JSON only without its comments/, p);
    assert.match(
      f.message,
      /does not know whether the reader of that tool accepts comments/,
      p,
    );
  }
  assert.equal(r.code, 0, r.stderr);
});

test("a tool configuration file that stays broken without its comments keeps the Gate", async (t) => {
  const r = await structuredRun(t, {
    ".toolrc.json": '{\n  // a comment\n  "a": [1, 2,]\n}\n',
    "other.config.json": '{\n  // a comment\n  "a": \n}\n',
  });
  for (const p of [".toolrc.json", "other.config.json"]) {
    const f = findingFor(r, p);
    assert.deepEqual(
      [f.rule_id, f.gate, f.severity],
      ["invalid-json", true, "error"],
      p,
    );
  }
  assert.equal(r.code, 1, r.stderr);
});

test("a commented JSON file that is no tool configuration file keeps the Gate", async (t) => {
  const r = await structuredRun(t, {
    "data/items.json": commentedConfig,
    "config.json": commentedConfig, // no dot before "config"
    "src/archive.json": commentedConfig, // does not end in "rc.json"
  });
  assert.deepEqual(pathsWithFindings(r).sort(), [
    "config.json",
    "data/items.json",
    "src/archive.json",
  ]);
  for (const f of structuredFindings(r)) {
    assert.deepEqual([f.rule_id, f.gate], ["invalid-json", true]);
  }
  assert.equal(r.code, 1, r.stderr);
});

test("a commented config file of an unknown tool in Test data is a note", async (t) => {
  const r = await structuredRun(t, {
    "test/fixtures/.toolrc.json": commentedConfig,
  });
  const f = findingFor(r, "test/fixtures/.toolrc.json");
  assert.deepEqual(
    [f.rule_id, f.gate, f.severity],
    ["json-with-comments", false, "note"],
  );
  assert.equal(r.code, 0, r.stderr);
});
