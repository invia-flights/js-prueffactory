// Seam A without Docker: a package.json that only marks the module type is no
// package, and the File classes follow the role of a folder (spec 19,
// ticket 02, finding G13).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
  testdataProject,
  type ListJSON,
} from "./listchecks.testutil.ts";

const root = '{"name":"app","version":"1.0.0"}';
const marker = '{"type":"module"}';

/** packagePaths are the paths of the package Contexts of a listing. */
function packagePaths(l: ListJSON): string[] {
  return l.contexts.filter((c) => c.kind === "package").map((c) => c.path);
}

/** syntaxParseAt is the Applicability of syntax.parse for a package. */
function syntaxParseAt(l: ListJSON, path: string): string {
  return applicabilityAt(l, "syntax.parse", "package", path)[0];
}

test("a package.json with only a type below a package makes no second package", async (t) => {
  const dir = projectWith(t, {
    "package.json": root,
    "src/index.js": "console.log(1);\n",
    "src/esm/package.json": marker,
    "src/esm/util.js": "export const a = 1;\n",
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  assert.deepEqual(packagePaths(l), ["."]);
  assert.equal(syntaxParseAt(l, "."), "applicable");
});

test("the test project marker-manifest has one package Context and a package for syntax.parse", async (t) => {
  const l = await listChecksJSON(
    t,
    testdataProject("marker-manifest"),
    "--format",
    "json",
  );
  assert.deepEqual(packagePaths(l), ["."]);
  assert.equal(syntaxParseAt(l, "."), "applicable");
});

test("a package.json with only a type stays a package when a lockfile is beside it", async (t) => {
  const dir = projectWith(t, {
    "package.json": root,
    "src/esm/package.json": marker,
    "src/esm/package-lock.json": '{"lockfileVersion":3,"packages":{}}',
    "src/esm/util.js": "export const a = 1;\n",
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  assert.deepEqual(packagePaths(l), [".", "src/esm"]);
});

test("a manifest with a name, scripts or a dependency section stays a package", async (t) => {
  const dir = projectWith(t, {
    "package.json": root,
    "a/package.json": '{"type":"module","name":"a"}',
    "b/package.json": '{"type":"module","scripts":{"test":"node --test"}}',
    "c/package.json": '{"type":"module","dependencies":{}}',
    "d/package.json": '{"type":"module","devDependencies":{"mocha":"10.0.0"}}',
    "e/package.json": '{"type":"module","peerDependencies":{}}',
    "f/package.json": '{"type":"module","optionalDependencies":{}}',
    "g/package.json": marker,
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  assert.deepEqual(packagePaths(l), [".", "a", "b", "c", "d", "e", "f"]);
});

test("a package.json that only marks the type and has no package around it stays a package", async (t) => {
  const dir = projectWith(t, {
    "package.json": marker,
    "index.js": "export const a = 1;\n",
    "deep/package.json": marker,
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  assert.deepEqual(packagePaths(l), ["."]);
  assert.equal(syntaxParseAt(l, "."), "applicable");
});

test("a marker below a marker with no package around both is one package", async (t) => {
  const dir = projectWith(t, {
    "x/package.json": marker,
    "x/y/package.json": marker,
    "x/y/z.js": "export const a = 1;\n",
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  assert.deepEqual(packagePaths(l), ["x"]);
});

test("a manifest that cannot be read is a package, not a marker", async (t) => {
  const dir = projectWith(t, {
    "package.json": root,
    "src/esm/package.json": '{"type":"module",}',
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  assert.deepEqual(packagePaths(l), [".", "src/esm"]);
});

test("a package whose only JavaScript file is below a folder named build or coverage has a file for the code Checks", async (t) => {
  for (const file of [
    "src/build/x.js",
    "scripts/build/run.js",
    "src/coverage/report.js",
  ]) {
    const dir = projectWith(t, {
      "package.json": root,
      [file]: "let a = 1;\n",
    });
    const l = await listChecksJSON(t, dir, "--format", "json");
    assert.equal(syntaxParseAt(l, "."), "applicable", file);
  }
});

test("a package whose only JavaScript file is in dist, build or coverage in its folder has none", async (t) => {
  for (const file of [
    "dist/x.js",
    "build/x.js",
    "coverage/x.js",
    "Dist/x.js",
    "dist/deep/er/x.js",
  ]) {
    const dir = projectWith(t, {
      "package.json": root,
      [file]: "let a = 1;\n",
    });
    const l = await listChecksJSON(t, dir, "--format", "json");
    assert.equal(syntaxParseAt(l, "."), "not_applicable", file);
  }
});

test("a build folder directly in a nested package's folder is Build output there", async (t) => {
  const dir = projectWith(t, {
    "package.json": root,
    "packages/a/package.json": '{"name":"a"}',
    "packages/a/dist/x.js": "let a = 1;\n",
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  assert.equal(syntaxParseAt(l, "packages/a"), "not_applicable");
});

test("a package whose only JavaScript file is a .min.mjs or .min.cjs file has none for the code Checks", async (t) => {
  for (const file of ["x.min.mjs", "x.min.cjs", "x.min.js"]) {
    const dir = projectWith(t, {
      "package.json": root,
      [file]: "let a=1;\n",
    });
    const l = await listChecksJSON(t, dir, "--format", "json");
    assert.equal(syntaxParseAt(l, "."), "not_applicable", file);
  }
});
