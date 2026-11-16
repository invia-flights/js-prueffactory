import assert from "node:assert/strict";
import { test } from "node:test";

import {
  check,
  MissingDependency,
  RangeNotJudged,
  SpecifierChanged,
  SpecifierMismatch,
} from "./consistency.ts";
import { parseLock } from "./lockfile.ts";
import { text, v3Lock } from "./lockfile.testutil.ts";
import { parseManifest } from "./manifest.ts";

// Ports of internal/lockfile/consistency_test.go.

const lock = (doc: string) => parseLock(text(doc));
const manifest = (doc: string) => parseManifest(text(doc));

test("a consistent manifest and lockfile have no mismatches", () => {
  const m = manifest(
    '{"dependencies": {"a": "^1.0.0"}, "devDependencies": {"b": "~2.1.0"}}',
  );
  assert.deepEqual(check(m, lock(v3Lock)), []);
});

test("a dependency that the lockfile lacks is reported", () => {
  const m = manifest(
    '{"dependencies": {"a": "^1.0.0", "z": "^9.0.0"}, "devDependencies": {"b": "~2.1.0"}}',
  );
  assert.deepEqual(check(m, lock(v3Lock)), [
    {
      kind: MissingDependency,
      name: "z",
      section: "dependencies",
      specifier: "^9.0.0",
      lockVersion: "",
      lockName: "",
      lockSpecifier: "",
    },
  ]);
});

test("a locked version that does not satisfy the range is reported (spec 18, X1)", () => {
  const m = manifest(
    '{"dependencies": {"a": "^1.0.0"}, "devDependencies": {"b": "^3.0.0"}}',
  );
  assert.deepEqual(check(m, lock(v3Lock)), [
    {
      kind: SpecifierMismatch,
      name: "b",
      section: "devDependencies",
      specifier: "^3.0.0",
      lockVersion: "2.1.4",
      lockName: "",
      lockSpecifier: "",
    },
  ]);
});

test("a dependency the root entry declares but no package entry installs is missing", () => {
  const l = lock(
    '{"lockfileVersion": 3, "packages": {"": {"dependencies": {"a": "^1.0.0"}}}}',
  );
  const got = check(manifest('{"dependencies": {"a": "^1.0.0"}}'), l);
  assert.equal(got.length, 1);
  assert.equal(got[0]?.kind, MissingDependency);
  assert.equal(got[0].name, "a");
});

test("a linked dependency counts as present", () => {
  const l = lock(
    '{"lockfileVersion": 3, "packages": {"": {"dependencies": {"l": "file:../l"}}, "node_modules/l": {"resolved": "../l", "link": true}}}',
  );
  assert.deepEqual(
    check(manifest('{"dependencies": {"l": "file:../l"}}'), l),
    [],
  );
});

test("mismatches come in a stable order", () => {
  const l = lock('{"lockfileVersion": 3, "packages": {"": {}}}');
  const m = manifest(
    '{"devDependencies": {"y": "1"}, "dependencies": {"z": "1", "b": "1"}}',
  );
  assert.deepEqual(
    check(m, l).map((mm) => `${mm.section}:${mm.name}`),
    ["dependencies:b", "dependencies:z", "devDependencies:y"],
  );
});

test("a specifier that names a place is compared as text and a difference is only a change (spec 18, ticket 02)", () => {
  const l = lock(
    '{"lockfileVersion": 3, "packages": {"": {"dependencies": {"g": "github:o/g#aaa", "h": "github:o/h#bbb"}}, "node_modules/g": {"version": "1.0.0"}, "node_modules/h": {"version": "1.0.0"}}}',
  );
  const m = manifest(
    '{"dependencies": {"g": "github:o/g#ccc", "h": "github:o/h#bbb"}}',
  );
  assert.deepEqual(check(m, l), [
    {
      kind: SpecifierChanged,
      name: "g",
      section: "dependencies",
      specifier: "github:o/g#ccc",
      lockVersion: "",
      lockName: "",
      lockSpecifier: "github:o/g#aaa",
    },
  ]);
});

test("an alias is judged by the locked package's name and version", () => {
  const l = lock(
    '{"lockfileVersion": 3, "packages": {"": {}, "node_modules/a": {"name": "real", "version": "2.1.0"}, "node_modules/b": {"name": "other", "version": "2.1.0"}, "node_modules/c": {"name": "real", "version": "1.0.0"}, "node_modules/d": {"version": "1.0.0"}, "node_modules/e": {"name": "@s/real", "version": "5.0.0"}}}',
  );
  const m = manifest(
    '{"dependencies": {"a": "npm:real@^2.0.0", "b": "npm:real@^2.0.0", "c": "npm:real@^2.0.0", "d": "npm:real@latest", "e": "npm:@s/real@^5"}}',
  );
  assert.deepEqual(
    check(m, l).map((mm) => [mm.name, mm.kind, mm.lockName, mm.lockVersion]),
    [
      ["b", SpecifierMismatch, "other", ""],
      ["c", SpecifierMismatch, "", "1.0.0"],
      ["d", SpecifierMismatch, "d", ""],
    ],
  );
});

test("a range longer than 256 bytes is a change when the record differs, and nothing when it is the same", () => {
  const long = Array.from(
    { length: 60 },
    (_, i) => `^${String(i + 5)}.0.0`,
  ).join(" || ");
  const l = lock(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { a: long, b: "^1.0.0" } },
        "node_modules/a": { version: "1.0.0" },
        "node_modules/b": { version: "1.0.0" },
      },
    }),
  );
  const m = manifest(JSON.stringify({ dependencies: { a: long, b: long } }));
  assert.deepEqual(
    check(m, l).map((mm) => [mm.name, mm.kind, mm.lockSpecifier]),
    [
      ["a", RangeNotJudged, ""],
      ["b", SpecifierChanged, "^1.0.0"],
    ],
  );
});

test("an alias with a range longer than 256 bytes is unjudged too", () => {
  const long = Array.from(
    { length: 60 },
    (_, i) => `^${String(i + 5)}.0.0`,
  ).join(" || ");
  const l = lock(
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { a: `npm:real@${long}` } },
        "node_modules/a": { name: "real", version: "1.0.0" },
      },
    }),
  );
  const m = manifest(
    JSON.stringify({ dependencies: { a: `npm:real@${long}` } }),
  );
  assert.deepEqual(
    check(m, l).map((mm) => [mm.name, mm.kind]),
    [["a", RangeNotJudged]],
  );
});

test("a range of exactly 256 bytes is judged", () => {
  const range = `${"^3.0.0 || ".repeat(25)}^1.0.0`;
  assert.equal(Buffer.byteLength(range), 256);
  const l = lock(
    '{"lockfileVersion": 3, "packages": {"": {}, "node_modules/a": {"version": "1.0.0"}}}',
  );
  assert.deepEqual(
    check(manifest(JSON.stringify({ dependencies: { a: range } })), l),
    [],
  );
});

test("a range is judged by the locked version, not by the root entry's record", () => {
  const l = lock(
    '{"lockfileVersion": 3, "packages": {"": {"dependencies": {"a": "^1.0.0"}}, "node_modules/a": {"version": "1.2.0"}, "node_modules/c": {"version": "3.0.0"}}}',
  );
  assert.deepEqual(
    check(manifest('{"dependencies": {"a": "^1.1.0", "c": "^3.0.0"}}'), l),
    [],
  );
});

test("a dist-tag, a range that does not parse and a linked entry are not judged", () => {
  const l = lock(
    '{"lockfileVersion": 3, "packages": {"": {}, "node_modules/a": {"version": "1.2.0"}, "node_modules/l": {"resolved": "../l", "link": true}}}',
  );
  const m = manifest(
    '{"dependencies": {"a": "latest", "b": ">=1 <<2", "l": "^1.0.0"}}',
  );
  assert.deepEqual(
    check(m, l).map((mm) => mm.name),
    ["b"],
    "only b, which the lockfile does not install, is reported",
  );
});

test("dependency names are ordered by bytes, not UTF-16 units", () => {
  const l = lock('{"lockfileVersion": 3, "packages": {"": {}}}');
  const m = manifest('{"dependencies": {"\u{1f600}": "1", "\uff61": "1"}}');
  assert.deepEqual(
    check(m, l).map((mm) => mm.name),
    ["\uff61", "\u{1f600}"],
  );
});
