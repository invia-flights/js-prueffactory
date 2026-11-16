// Marker manifests and File classes below packages (spec 19, ticket 02,
// finding G13). The Go build made a package of every package.json; the two
// entries of go-oracle.json that held a package.json with no name, no
// scripts and no dependencies ("workspaces and managers" and "build steps")
// are dropped, and these tests state the answers themselves, on the same
// folders with a name in each manifest that is meant to stay a package.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { NPM } from "../lockfile/detect.ts";
import { fileOf, project } from "./discovery.testutil.ts";
import {
  BuildOutput,
  discover,
  Documentation,
  type Project,
  Source,
  TestCode,
  TestData,
} from "./discovery.ts";

function pkg(p: Project, path: string): Project["packages"][0] {
  const found = p.packages.find((x) => x.path === path);
  assert.ok(found, `no package ${path}`);
  return found;
}

test("workspaces and managers: every package keeps its manager and its workspace", () => {
  const p = project({
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/a/package.json": '{"name":"a"}',
    "packages/b/package.json": '{"name":"b","packageManager":"pnpm@9.0.0"}',
    "tools/c/package.json": "{}",
    "tools/c/yarn.lock": "",
    "tools/d/e/.nvmrc": "20",
    "tools/d/e/package.json": '{"name":"e"}',
    "tools/d/package.json": '{"workspaces":{"packages":["e"]}}',
  });
  assert.deepEqual(
    p.packages.map((x) => x.path),
    [".", "packages/a", "packages/b", "tools/c", "tools/d", "tools/d/e"],
  );
  assert.equal(pkg(p, "packages/b").manager, "pnpm");
  assert.equal(pkg(p, "tools/c").manager, "yarn", "the lockfile keeps it");
  assert.equal(pkg(p, "packages/a").manager, NPM);
  assert.equal(
    pkg(p, "packages/a").installUnsupported?.code,
    "workspaces_unsupported",
  );
  assert.equal(
    pkg(p, "tools/d/e").installUnsupported?.reason,
    "the package is a member of the npm workspace of tools/d, and js-prueffactory does not support npm workspaces",
  );
});

test("a workspace member's manifest with no name is a marker of the root package", () => {
  const p = project({
    "package.json": '{"workspaces":["packages/*"]}',
    "packages/a/package.json": "{}",
    "packages/a/index.js": "",
  });
  assert.deepEqual(
    p.packages.map((x) => x.path),
    ["."],
  );
  assert.equal(fileOf(p, "packages/a/index.js").contextID, "C-0002");
  assert.equal(
    fileOf(p, "packages/a/index.js").packageRel,
    "packages/a/index.js",
  );
});

test("build steps: each package keeps its own build step", () => {
  const p = project({
    "base.json": '{"compilerOptions":{"declaration":true}}',
    "package.json": '{"scripts":{"b":"\\"tsc\\" -p .","a":"tsc --NOEMIT"}}',
    "packages/x/package.json": '{"name":"x","babel":null}',
    "packages/y/.swcrc": "{}",
    "packages/y/package.json": '{"name":"y"}',
    "packages/z/a.cts": "",
    "packages/z/package.json": '{"scripts":{"build":"vite build"}}',
    "packages/z/tsconfig.json":
      '{"compilerOptions":{"outDir":null,"rootDir":""}}',
    "src/a.tsx": "",
    "tsconfig.json": '{"extends":["./base", 5, "../outside"]}',
  });
  assert.equal(
    pkg(p, ".").buildStepReason,
    "tsconfig.json next to TypeScript sources, with the compiler option declaration",
  );
  assert.equal(
    pkg(p, "packages/x").buildStepReason,
    "Babel configuration in package.json",
  );
  assert.equal(pkg(p, "packages/y").buildStepReason, "SWC config .swcrc");
  assert.equal(
    pkg(p, "packages/z").buildStepReason,
    "tsconfig.json next to TypeScript sources, and scripts.build builds them",
  );
});

test("the files below a marker belong to the enclosing package, and the marker stays among them", () => {
  const p = project({
    "package.json": '{"name":"app"}',
    "src/esm/package.json": '{"type":"module"}',
    "src/esm/util.js": "",
  });
  assert.deepEqual(
    p.packages.map((x) => x.path),
    ["."],
  );
  const util = fileOf(p, "src/esm/util.js");
  assert.equal(util.contextID, "C-0002");
  assert.equal(util.packageRel, "src/esm/util.js");
  assert.ok(
    pkg(p, ".").files.some((f) => f.path === "src/esm/package.json"),
    "the marker is part of the package's files",
  );
});

test("a marker below a package and a manifest with a name below the marker", () => {
  const p = project({
    "package.json": '{"name":"app"}',
    "src/esm/package.json": '{"type":"module"}',
    "src/esm/deep/package.json": '{"name":"deep"}',
    "src/esm/deep/a.js": "",
  });
  assert.deepEqual(
    p.packages.map((x) => x.path),
    [".", "src/esm/deep"],
  );
  assert.equal(fileOf(p, "src/esm/deep/a.js").contextID, "C-0003");
});

test("a lockfile of any package manager beside a manifest keeps it a package", () => {
  for (const lock of [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
  ]) {
    const p = project({
      "package.json": '{"name":"app"}',
      "sub/package.json": '{"type":"module"}',
      [`sub/${lock}`]: "",
    });
    assert.deepEqual(
      p.packages.map((x) => x.path),
      [".", "sub"],
      lock,
    );
  }
});

test("a manifest with a key __proto__ or an array is still read for its keys", () => {
  const p = project({
    "package.json": '{"name":"app"}',
    "a/package.json": '{"__proto__":{"name":"x"},"type":"module"}',
    "b/package.json": '{"bundledDependencies":["x"]}',
  });
  assert.deepEqual(
    p.packages.map((x) => x.path),
    [".", "b"],
    "__proto__ is no name",
  );
});

test("File classes: dist, build and coverage count only directly in a package's folder", () => {
  const p = project({
    "package.json": '{"name":"app"}',
    "dist/bundle.js": "",
    "packages/other/package.json": '{"name":"other"}',
    "packages/other/Build/w.js": "",
    "build/deep/x.js": "",
    "coverage/lcov.info": "",
    "src/build/x.js": "",
    "scripts/build/run.js": "",
    "src/coverage/report.js": "",
    "packages/lib/package.json": '{"name":"lib"}',
    "packages/lib/dist/x.js": "",
    "packages/lib/src/dist/y.js": "",
    "packages/dist/z.js": "",
  });
  const want: Record<string, string> = {
    "dist/bundle.js": BuildOutput,
    "packages/other/Build/w.js": BuildOutput,
    "build/deep/x.js": BuildOutput,
    "coverage/lcov.info": BuildOutput,
    "src/build/x.js": Source,
    "scripts/build/run.js": Source,
    "src/coverage/report.js": Source,
    "packages/lib/dist/x.js": BuildOutput,
    "packages/lib/src/dist/y.js": Source,
    "packages/dist/z.js": Source,
  };
  for (const [path, cls] of Object.entries(want)) {
    assert.equal(fileOf(p, path).class, cls, path);
  }
});

test("File classes: the root folder counts as a package's folder without a package.json", () => {
  const p = project({ "dist/a.js": "", "src/dist/b.js": "" });
  assert.equal(fileOf(p, "dist/a.js").class, BuildOutput);
  assert.equal(fileOf(p, "src/dist/b.js").class, Source);
});

test("File classes: folder names are read without regard to case", () => {
  const p = project({
    "package.json": '{"name":"app"}',
    "Test/a.test.js": "",
    "Tests/b.js": "",
    "Docs/guide.md": "",
    "Docs/openapi.yaml": "",
    "Fixtures/data.js": "",
  });
  assert.equal(fileOf(p, "Test/a.test.js").class, TestCode);
  assert.equal(fileOf(p, "Tests/b.js").class, TestCode);
  assert.equal(fileOf(p, "Docs/guide.md").class, Documentation);
  assert.equal(fileOf(p, "Docs/openapi.yaml").class, Documentation);
  assert.equal(fileOf(p, "Fixtures/data.js").class, "test_data");
});

test("File classes: .min.js, .min.mjs and .min.cjs are Build output", () => {
  const p = project({
    "package.json": '{"name":"app"}',
    "a.min.js": "",
    "b.min.mjs": "",
    "c.min.cjs": "",
    "d.min.json": "",
    "min.mjs": "",
  });
  assert.equal(fileOf(p, "a.min.js").class, BuildOutput);
  assert.equal(fileOf(p, "b.min.mjs").class, BuildOutput);
  assert.equal(fileOf(p, "c.min.cjs").class, BuildOutput);
  assert.equal(fileOf(p, "d.min.json").class, Source);
  assert.equal(fileOf(p, "min.mjs").class, Source);
});

test("a package.json in a build folder directly in a package's folder or in Test data is no package", () => {
  const p = project({
    "package.json": '{"name":"app"}',
    "dist/package.json": '{"name":"built"}',
    "Fixtures/pkg/package.json": '{"name":"fixture"}',
    "x/dist/package.json": '{"name":"in-x-dist"}',
  });
  assert.deepEqual(
    p.packages.map((q) => q.path),
    [".", "x/dist"],
  );
});

// The folder rules the File classes had before this ticket, for the test
// projects: their only Build output folders sit directly in a package's
// folder, and none has a folder whose name differs from a class folder in case
// only, so every File class stays what it was.
function previousClass(rel: string): string {
  const parts = rel.split("/");
  const base = parts.pop() ?? "";
  const has = (names: string[]) => parts.some((p) => names.includes(p));
  if (has(["fixtures", "__fixtures__", "testdata", "__mocks__"])) {
    return TestData;
  }
  if (has(["dist", "build", "coverage"]) || base.endsWith(".min.js")) {
    return BuildOutput;
  }
  const prose = /\.(md|mdx|markdown|rst|adoc|txt)$/i.test(base);
  const code = /\.(c|m)?(j|t)sx?$/i.test(base);
  if (prose || (has(["docs", "doc"]) && !code)) return Documentation;
  return has(["test", "tests", "__tests__", "spec"]) ? TestCode : Source;
}

test("the test projects keep their File classes", () => {
  const root = join(import.meta.dirname, "..", "..", "testdata", "projects");
  for (const name of readdirSync(root)) {
    for (const f of discover(join(root, name)).files) {
      assert.equal(f.class, previousClass(f.path), `${name}/${f.path}`);
    }
  }
});

test("deep chains of folders cost one step per folder", () => {
  const deep = Array.from({ length: 200 }, (_, i) => `d${String(i)}`).join("/");
  const files: Record<string, string> = { "package.json": '{"name":"app"}' };
  for (let i = 0; i < 300; i++) files[`${deep}/f${String(i)}.js`] = "";
  files[`${deep}/package.json`] = '{"type":"module"}';
  const started = Date.now();
  const p = project(files);
  assert.equal(p.packages.length, 1);
  assert.ok(
    Date.now() - started < 30_000,
    "discovery of a deep chain took too long",
  );
});
