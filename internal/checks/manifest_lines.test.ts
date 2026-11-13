import assert from "node:assert/strict";
import { test } from "node:test";

import { manifestLineKey, scanManifestLines } from "./manifest_lines.ts";

function scan(text: string, names: string[]) {
  const gen = scanManifestLines(Buffer.from(text), new Set(names));
  let step = gen.next();
  while (step.done !== true) {
    step = gen.next();
  }
  return step.value;
}

test("scanManifestLines finds a dependency in its section, by line and byte column", () => {
  const text = [
    "{",
    '  "name": "x",',
    '  "dependencies": {',
    '    "a": "1.0.0",',
    '    "lib": "file:libs/lib"',
    "  },",
    '  "devDependencies": {',
    '    "dev": "file:dev"',
    "  }",
    "}",
  ].join("\n");

  const got = scan(text, ["lib", "dev"]);

  assert.deepEqual(got.get(manifestLineKey("dependencies", "lib")), [5, 5]);
  assert.deepEqual(got.get(manifestLineKey("devDependencies", "dev")), [8, 5]);
  assert.equal(got.size, 2);
});

test("scanManifestLines ignores the same name in another object and a value that looks like a key", () => {
  const text = [
    "{",
    '  "description": "\\"lib\\": 1",',
    '  "overrides": { "lib": "1.0.0" },',
    '  "peerDependencies": { "lib": "*" },',
    '  "dependencies": {',
    '    "x": { "lib": "nested" },',
    '    "lib": "file:libs/lib"',
    "  }",
    "}",
  ].join("\n");

  assert.deepEqual(
    scan(text, ["lib"]).get(manifestLineKey("dependencies", "lib")),
    [7, 5],
  );
});

test("scanManifestLines reads an escaped name, counts the column in bytes and takes the first of a duplicate", () => {
  const text = [
    "{",
    '  "dependencies": {',
    '    "é\\u0041": "file:a", "\\"q": "file:q", "é\\u0041": "file:again"',
    "  }",
    "}",
  ].join("\n");

  const got = scan(text, ["éA", '"q']);

  assert.deepEqual(got.get(manifestLineKey("dependencies", "éA")), [3, 5]);
  // the first name is 10 bytes long, as the é takes two
  assert.deepEqual(got.get(manifestLineKey("dependencies", '"q')), [3, 27]);
});

test("scanManifestLines gives nothing for text that is no package.json and does not fail", () => {
  for (const text of [
    "",
    "[",
    '{"dependencies": {"lib',
    '{"dependencies": {"li\\',
    "]]]]{{{{",
    '"dependencies": {"lib": "x"}',
    "\0\0\0",
  ]) {
    assert.equal(scan(text, ["lib"]).size, 0, JSON.stringify(text));
  }
});

test("scanManifestLines needs no stack for deep nesting and gives the event loop a turn on a big text", () => {
  const depth = 2_000_000;
  const deep = "[".repeat(depth) + "]".repeat(depth);
  assert.equal(scan(deep, ["lib"]).size, 0);

  const big = '{"dependencies": {' + " ".repeat(3 << 20) + '"lib": "file:x"}}';
  const gen = scanManifestLines(Buffer.from(big), new Set(["lib"]));
  let pauses = 0;
  let step = gen.next();
  while (step.done !== true) {
    pauses++;
    step = gen.next();
  }

  assert.ok(pauses >= 2, `${String(pauses)} pauses`);
  assert.deepEqual(step.value.get(manifestLineKey("dependencies", "lib")), [
    1,
    (3 << 20) + 19,
  ]);
});
