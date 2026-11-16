// One table for the one function that says whether a path is a JavaScript file
// of the kind ESLint and `node --check` read. eslint_run.ts and syntax_parse.ts
// each had a copy; the cases are those of both.
import assert from "node:assert/strict";
import { test } from "node:test";

import { isJavaScript } from "./javascript_files.ts";

const cases: [path: string, want: boolean][] = [
  ["index.js", true],
  ["src/deep/server.cjs", true],
  ["lib/esm.mjs", true],
  [".hidden.js", true],
  ["a.test.js", true],
  ["index.ts", false],
  ["index.mts", false],
  ["component.jsx", false],
  ["index.json", false],
  ["index.js.map", false],
  ["index.min.js.gz", false],
  ["README.md", false],
  ["Makefile", false],
  ["js", false],
  [".js", true], // path.Ext: a name that is only an extension has it
  ["src.js/readme", false],
  ["UPPER.JS", false],
  ["", false],
];

for (const [path, want] of cases) {
  test(`isJavaScript(${JSON.stringify(path)}) is ${String(want)}`, () => {
    assert.equal(isJavaScript(path), want);
  });
}
