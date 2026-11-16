// tests.smells and focused tests of node:test: the combined ESLint run with
// the Check's rules, against the toolset's own ESLint and plugins, no Docker.
// The module format of a file must not decide whether a focused test is found.
// Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { test } from "node:test";

import "./all.ts";
import { runESLint } from "./eslint_toolset.testutil.ts";
import { interpretTestsSmells, testsSmellsID } from "./tests_smells.ts";
import { typesInput } from "./types.testutil.ts";

/**
 * focusedHits lists the places where tests.smells finds a focused test, as
 * "path:line", for the files.
 */
function focusedHits(
  t: Parameters<typeof typesInput>[0],
  files: Record<string, string>,
): string[] {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    ...files,
  });
  const run = runESLint(t, input, [testsSmellsID]);
  const res = interpretTestsSmells(input, run);
  return (res.findings ?? [])
    .filter((f) => f.rule_id === "mocha/no-exclusive-tests")
    .map(
      (f) =>
        `${f.locations[0]?.path ?? ""}:${String(f.locations[0]?.start?.line)}`,
    );
}

test("a CommonJS file that gets test, it and describe from require('node:test') has its focused tests found", (t) => {
  const hits = focusedHits(t, {
    "test/a.test.js": [
      "'use strict';",
      "const { test, describe, it } = require('node:test');",
      "test.only('one', () => {});",
      "it.only('two', () => {});",
      "describe.only('three', () => {});",
      "test('four', { only: true }, () => {});",
      "test('fine', () => {});",
      "test('also fine', { only: false }, () => {});",
      "",
    ].join("\n"),
  });

  assert.deepEqual(hits, [
    "test/a.test.js:3",
    "test/a.test.js:4",
    "test/a.test.js:5",
    "test/a.test.js:6",
  ]);
});

test("a CommonJS file that keeps the object of require('node:test') has its focused tests found through the object and its members", (t) => {
  const hits = focusedHits(t, {
    "test/a.test.js": [
      "'use strict';",
      "const nt = require('node:test');",
      "nt.only('one', () => {});",
      "nt.test.only('two', () => {});",
      "nt.it.only('three', () => {});",
      "nt.describe.only('four', () => {});",
      "nt('five', { only: true }, () => {});",
      "nt.test('six', { only: true }, () => {});",
      "nt.test('fine', () => {});",
      "",
    ].join("\n"),
    "test/b.test.js": [
      "'use strict';",
      "const { test: t, describe: d } = require('node:test');",
      "const it2 = require('node:test').it;",
      "t.only('one', () => {});",
      "d.only('two', () => {});",
      "it2.only('three', () => {});",
      "",
    ].join("\n"),
  });

  assert.deepEqual(hits, [
    "test/a.test.js:3",
    "test/a.test.js:4",
    "test/a.test.js:5",
    "test/a.test.js:6",
    "test/a.test.js:7",
    "test/a.test.js:8",
    "test/b.test.js:4",
    "test/b.test.js:5",
    "test/b.test.js:6",
  ]);
});

test("an ES module that imports from node:test has its focused tests found for named, default and namespace imports", (t) => {
  const hits = focusedHits(t, {
    "test/named.test.mjs": [
      "import { test, describe, it } from 'node:test';",
      "test.only('one', () => {});",
      "it.only('two', () => {});",
      "describe.only('three', () => {});",
      "test('four', { only: true }, () => {});",
      "test('fine', () => {});",
      "",
    ].join("\n"),
    "test/namespace.test.mjs": [
      "import * as nt from 'node:test';",
      "nt.only('one', () => {});",
      "nt.test.only('two', () => {});",
      "nt.describe.only('three', () => {});",
      "nt.it('four', { only: true }, () => {});",
      "",
    ].join("\n"),
    "test/default.test.mjs": [
      "import test from 'node:test';",
      "test.only('one', () => {});",
      "test('two', { only: true }, () => {});",
      "test.describe.only('three', () => {});",
      "",
    ].join("\n"),
  });

  assert.deepEqual(hits, [
    "test/default.test.mjs:2",
    "test/default.test.mjs:3",
    "test/default.test.mjs:4",
    "test/named.test.mjs:2",
    "test/named.test.mjs:3",
    "test/named.test.mjs:4",
    "test/named.test.mjs:5",
    "test/namespace.test.mjs:2",
    "test/namespace.test.mjs:3",
    "test/namespace.test.mjs:4",
    "test/namespace.test.mjs:5",
  ]);
});

test("a call that only looks like a node:test call is not a focused test", (t) => {
  const hits = focusedHits(t, {
    "test/own.test.js": [
      "'use strict';",
      "const test = { only() {} };",
      "test.only('mine', () => {});",
      "",
    ].join("\n"),
    "test/other.test.js": [
      "'use strict';",
      "const { test } = require('some-other-runner');",
      "test.only('theirs', () => {});",
      "test('theirs too', { only: true }, () => {});",
      "",
    ].join("\n"),
    "test/shadow.test.js": [
      "'use strict';",
      "const { test } = require('node:test');",
      "function helper(test) {",
      "  test.only('a parameter', () => {});",
      "}",
      "helper(test);",
      "",
    ].join("\n"),
  });

  assert.deepEqual(hits, []);
});

test("a focused test reported by the Mocha rule and by the node:test rule is one Finding", (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "test/a.test.mjs":
      "import { test } from 'node:test';\ntest.only('one', () => {});\n",
  });

  const run = runESLint(t, input, [testsSmellsID]);
  const res = interpretTestsSmells(input, run);

  assert.deepEqual(
    (res.findings ?? []).map((f) => [f.rule_id, f.locations[0]?.start?.line]),
    [["mocha/no-exclusive-tests", 2]],
  );
});
