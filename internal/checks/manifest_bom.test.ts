// A package.json that starts with a UTF-8 byte order mark is read the same
// everywhere (spec 19, G6, review part B): npm and Node accept it, so the
// readers that look at the manifest on their own (the lockfile load, the
// location of a dependency, the linters of lint.existing and the module type
// ESLint is given) strip it like readManifest does.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { load } from "../lockfile/load.ts";
import { Applicable } from "../resultset/types.ts";
import { impl, packageContext, tree, writeTree } from "./checks.testutil.ts";
import { readPackageFacts } from "./eslint_run.ts";
import { Input } from "./input.ts";

const bom = "﻿";

test("the lockfile load reads a package.json with a byte order mark", (t) => {
  const l = load(
    writeTree(t, {
      "package.json": bom + '{"dependencies": {"a": "^1.0.0"}}',
      "package-lock.json":
        '{"name":"x","lockfileVersion":3,"requires":true,"packages":{"":{"dependencies":{"a":"^1.0.0"}}}}',
    }),
  );
  assert.equal(l.manifestErr, null);
  assert.notEqual(l.manifest, null);
});

test("lint.existing finds Biome in a package.json with a byte order mark", (t) => {
  const proj = tree(t, {
    "package.json": bom + '{"devDependencies":{"@biomejs/biome":"2.1.2"}}',
  });
  const c = packageContext(proj, ".");
  assert.equal(impl("lint.existing").applicability(proj, c)[0], Applicable);
});

test("ESLint gets the module type of a package.json with a byte order mark", (t) => {
  const root = writeTree(t, {
    "package.json": bom + '{"name":"x","type":"module"}',
  });
  const proj = discover(root);
  const input = new Input({
    project: proj,
    context: packageContext(proj, "."),
    originalPath: "/original",
    snapshotDir: root,
  });
  assert.equal(readPackageFacts(input).moduleType, true);
});

const localFileDependency = new URL(
  "../../testdata/projects/local-file-dependency/package-lock.json",
  import.meta.url,
).pathname;

/** integrityPlace is the position that security.integrity gives the dependency-file Finding of a one-line package.json. */
async function integrityPlace(
  t: TestContext,
  prefix: string,
): Promise<[number | null | undefined, number | null | undefined]> {
  const root = writeTree(t, {
    "package.json":
      prefix +
      '{"name":"local-file-dependency","version":"1.0.0","private":true,"dependencies":{"shared-lib":"file:libs/shared-lib"},"devDependencies":{"dev-tool":"file:tools/dev-tool"}}',
    "package-lock.json": readFileSync(localFileDependency, "utf8"),
  });
  const proj = discover(root);
  const res = await impl("security.integrity").run(
    new AbortController().signal,
    new Input({
      project: proj,
      context: packageContext(proj, "."),
      originalPath: "/original",
      snapshotDir: root,
    }),
  );
  assert.equal(res.status, "completed", res.reason);
  const found = (res.findings ?? []).find(
    (f) => f.rule_id === "dependency-file",
  );
  assert.ok(found, "a dependency-file Finding");
  const at = found.locations[0]?.start;
  return [at?.line, at?.column];
}

test("security.integrity places a dependency of a package.json with a byte order mark at the same column as without it", async (t) => {
  const plain = await integrityPlace(t, "");
  const marked = await integrityPlace(t, bom);

  assert.equal(plain[0], 1);
  assert.deepEqual(marked, plain);
});
