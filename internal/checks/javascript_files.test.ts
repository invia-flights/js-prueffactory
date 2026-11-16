// One table for the one function that says whether a path is a JavaScript file
// of the kind ESLint and `node --check` read. eslint_run.ts and syntax_parse.ts
// each had a copy; the cases are those of both.
import assert from "node:assert/strict";
import { test } from "node:test";

import { isJavaScript, isJavaScriptOrJsx } from "./javascript_files.ts";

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

// modules.cycles also reads .jsx (dependency-cruiser parses it); the others do not.
const orJsxCases: [path: string, want: boolean][] = [
  ["index.js", true],
  ["lib/esm.mjs", true],
  ["src/server.cjs", true],
  ["component.jsx", true],
  ["src/deep/component.jsx", true],
  ["index.ts", false],
  ["component.tsx", false],
  ["UPPER.JSX", false],
  ["index.json", false],
  ["", false],
];

for (const [path, want] of orJsxCases) {
  test(`isJavaScriptOrJsx(${JSON.stringify(path)}) is ${String(want)}`, () => {
    assert.equal(isJavaScriptOrJsx(path), want);
  });
}
