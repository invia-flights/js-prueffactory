// The table of JSON files that may hold comments (spec 18, P2). A fast test
// reads the table itself: every entry must cite the reader's documentation or
// source, so that the next tool is one entry whose reason can be checked.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compilerOptionsSource,
  hasTopLevelCompilerOptions,
  isToolConfigFile,
  jsonAllowsByName,
  jsonFileTable,
} from "./json_comments.ts";

test("every entry of the table cites the documentation or source of its reader", () => {
  assert.ok(jsonFileTable.length >= 14);
  const names = new Set<string>();
  for (const e of [...jsonFileTable, compilerOptionsSource]) {
    const what = "names" in e ? e.names : "the compilerOptions rule";
    assert.match(e.source, /^https:\/\/[a-z0-9.-]+\.[a-z]+\//, what);
    assert.ok(e.says.length >= 40, `${what}: says what the source says`);
    if ("names" in e) {
      assert.ok(!names.has(e.names), `${what} is listed twice`);
      names.add(e.names);
    }
  }
});

test("a source on a branch says when it was read, and says nothing its page does not state", () => {
  for (const e of jsonFileTable) {
    if (e.source.includes("/blob/main/")) {
      assert.match(e.says, /main branch, read 2026-11/, e.names);
    }
  }
  // Nothing the entries state as a reason is a guess about another tool:
  // these words stood in the table before the sources were re-read.
  for (const e of jsonFileTable) {
    assert.ok(!e.says.includes("accepts trailing commas too"), e.names);
    assert.ok(!e.says.includes("reference tooling"), e.names);
    assert.ok(!e.says.includes("JSON5-tolerant"), e.names);
  }
});

test("the entries whose source does not state all they allow are listed, each with what is missing", () => {
  const unconfirmed = jsonFileTable
    .filter((e) => e.unconfirmed !== undefined)
    .map((e) => e.names);
  assert.deepEqual(unconfirmed, [
    "*.jsonc, biome.jsonc",
    "devcontainer.json, .devcontainer.json",
    "deno.json",
    "turbo.json",
    ".swcrc",
    "every .json file below a .vscode folder, at any depth",
    "every .json file below a .devcontainer folder, at any depth",
  ]);
  for (const e of jsonFileTable) {
    if (e.unconfirmed !== undefined) {
      assert.ok(e.unconfirmed.length >= 40, e.names);
    }
  }
});

test("the table says what the spec lists for each name", () => {
  const both = [
    "tsconfig.json",
    "tsconfig.base.json",
    "jsconfig.json",
    "a/b/tsconfig.build.json",
    "x/.vscode/settings.json",
    "x/.vscode/sub/x.json",
    ".devcontainer/devcontainer.json",
    ".devcontainer/sub/x.json",
    "devcontainer.json",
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
    "biome.jsonc",
    "settings.jsonc",
  ];
  for (const p of both) {
    assert.equal(jsonAllowsByName(p), "commentsAndTrailingCommas", p);
  }
  for (const p of [
    ".mocharc.json",
    ".mocharc.jsonc",
    ".eslintrc",
    ".eslintrc.json",
    "biome.json",
  ]) {
    assert.equal(jsonAllowsByName(p), "commentsOnly", p);
  }
  for (const p of [
    "package.json",
    "sub/package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "config.json",
    "mytsconfig.json",
    "vscode/settings.json",
    "src/.vscodes/a.json",
  ]) {
    assert.equal(jsonAllowsByName(p), "strict", p);
  }
});

test("a top-level compilerOptions key is found through comments and trailing commas only", () => {
  const b = (s: string) => Buffer.from(s);
  assert.equal(
    hasTopLevelCompilerOptions(
      b('{ // c\n "compilerOptions": { "strict": true, },\n}'),
    ),
    true,
  );
  assert.equal(
    hasTopLevelCompilerOptions(b('{"a": {"compilerOptions": 1}}')),
    false,
  );
  assert.equal(hasTopLevelCompilerOptions(b('["compilerOptions"]')), false);
  assert.equal(hasTopLevelCompilerOptions(b('{"compilerOptions": ')), false);
  assert.equal(hasTopLevelCompilerOptions(b("{}")), false);
});

test("a tool configuration file is told by its name or by a folder that starts with a dot", () => {
  for (const p of [
    ".toolrc.json",
    "a/.toolrc.json",
    ".json",
    "toolrc.json",
    "x/tool-rc.json",
    "extra.config.json",
    "a/b/extra.config.json",
    ".tools/settings.json",
    "a/.tools/b/settings.json",
  ]) {
    assert.equal(isToolConfigFile(p), true, p);
  }
  for (const p of [
    "settings.json",
    "config.json",
    "src/archive.json",
    "rc.jsonx.json",
    "a/b/data.json",
    "app/tools./x.json",
  ]) {
    assert.equal(isToolConfigFile(p), false, p);
  }
});
