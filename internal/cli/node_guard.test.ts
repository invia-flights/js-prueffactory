import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Linter } from "eslint";

import { checkNodeVersion } from "./node_guard.js";
import { LineHook } from "./realrun.testutil.ts";

// The Node version guard is the one piece of the tool that an old Node must
// still run: bin/js-prueffactory.js and cli.main both use it.

const guardFile = new URL("./node_guard.js", import.meta.url);
const entryFile = new URL("../../bin/js-prueffactory.js", import.meta.url);

test("a Node older than 24 gets the refusal line and exit code 3", () => {
  const err = new LineHook();
  assert.equal(checkNodeVersion("22.9.0", err), 3);
  assert.equal(
    err.text,
    "js-prueffactory: needs Node 24 or newer, this is Node 22.9.0\n",
  );
  const old = new LineHook();
  assert.equal(checkNodeVersion("9.0.0", old), 3);
  assert.equal(
    old.text,
    "js-prueffactory: needs Node 24 or newer, this is Node 9.0.0\n",
  );
});

test("Node 24 and newer pass without a word", () => {
  for (const version of ["24.0.0", "24.11.1", "26.0.0", "100.1.2"]) {
    const err = new LineHook();
    assert.equal(checkNodeVersion(version, err), 0, version);
    assert.equal(err.text, "");
  }
});

test("the guard is plain ES2015 that an old Node can still parse", () => {
  // The oldest Node that starts the entry script is the first one with
  // ES modules and top-level await (14.8); the guard stays far below that.
  const source = readFileSync(guardFile, "utf8");
  const parse = (code: string): readonly { message: string }[] =>
    new Linter().verify(code, {
      languageOptions: { ecmaVersion: 2015, sourceType: "module" },
    });
  assert.deepEqual(parse(source), []);
  // The check can fail: newer syntax is a parse error.
  assert.notDeepEqual(parse("export const f = (a) => a ?? 1;"), []);
  assert.notDeepEqual(parse("export const f = async () => 1;"), []);
});

test("the entry script uses the guard and holds no second copy of it", () => {
  const entry = readFileSync(entryFile, "utf8");
  assert.match(
    entry,
    /^import \{ checkNodeVersion \} from "\.\.\/internal\/cli\/node_guard\.js";$/m,
  );
  assert.doesNotMatch(entry, /needs Node/);
  assert.doesNotMatch(entry, /versions\.node\.split/);
  const cli = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
  assert.doesNotMatch(cli, /needs Node/);
});
