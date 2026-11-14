// modules.cycles on TypeScript files and on the dev-dependency rule: js/depcruise.js
// executed on the host with the toolset's dependency-cruiser and TypeScript
// at the pinned versions and the Check's own rule file (config/depcruise.json),
// no Docker (spec checks-find-what-they-say, ticket 11, findings Q5 and Q3).
// The answer goes through the reader the Run uses and the Check's
// interpretation. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";
import "./all.ts";
import {
  cruiseTargets,
  cyclesEntryPoints,
  interpretCycles,
  parseCruiseResult,
} from "./modules_cycles.ts";
import { packageFolder } from "./eslint_run.ts";
import type { Result } from "./input.ts";
import { typesInput } from "./types.testutil.ts";

const rules = join(import.meta.dirname, "config", "depcruise.json");

/** installed makes an installed package of the given name, so that an import of it resolves. */
function installed(name: string): Record<string, string> {
  return {
    [`node_modules/${name}/package.json`]: `{"name":"${name}","version":"1.0.0","main":"index.js"}`,
    [`node_modules/${name}/index.js`]: "module.exports = {};\n",
  };
}

/**
 * cruise runs the helper on the files of the package that the Check builds and
 * returns the Check's own interpretation of the answer.
 */
async function cruise(
  t: TestContext,
  files: Record<string, string>,
): Promise<{ res: Result; targets: string[] }> {
  const input = typesInput(t, files);
  const [targets, held] = cruiseTargets(input.context);
  const answer = runHelper(
    t,
    "depcruise.js",
    JSON.stringify({
      depcruise: join(
        toolsetModules(),
        "dependency-cruiser",
        "bin",
        "dependency-cruiser.mjs",
      ),
      config: rules,
      root: packageFolder(input),
      files: targets,
    }),
  );
  assert.equal(answer.status, 0, answer.stderr);
  const res = interpretCycles(
    input,
    parseCruiseResult(answer.stdout),
    held,
    await cyclesEntryPoints(new AbortController().signal, input, targets),
  );
  return { res, targets };
}

function devImports(res: Result): string[] {
  return (res.findings ?? [])
    .filter((f) => f.rule_id === "dev-dependency-in-production")
    .map((f) => `${f.locations[0]?.path ?? ""} ${f.evidence[0]?.text ?? ""}`);
}

function cycleMembers(res: Result): string[][] {
  return (res.findings ?? [])
    .filter((f) => f.rule_id === "circular-import")
    .map((f) => f.locations.map((l) => l.path));
}

// Q3: a package that is a peer dependency of the project and also a
// devDependency (the usual layout of a plugin) is not missing in production.
void test("a package that is listed under devDependencies and also under another kind of dependency is not reported, one that is only a devDependency is", async (t) => {
  const { res } = await cruise(t, {
    "package.json": JSON.stringify({
      name: "plugin",
      version: "1.0.0",
      main: "src/index.js",
      dependencies: { "also-prod": "1.0.0" },
      peerDependencies: { "also-peer": "1.0.0" },
      optionalDependencies: { "also-optional": "1.0.0" },
      devDependencies: {
        "also-prod": "1.0.0",
        "also-peer": "1.0.0",
        "also-optional": "1.0.0",
        "only-dev": "1.0.0",
      },
    }),
    "src/index.js":
      "'use strict';\nconst a = require('also-prod');\nconst b = require('also-peer');\nconst c = require('also-optional');\nconst d = require('only-dev');\nmodule.exports = [a, b, c, d];\n",
    ...installed("also-prod"),
    ...installed("also-peer"),
    ...installed("also-optional"),
    ...installed("only-dev"),
  });

  assert.deepEqual(devImports(res), ["src/index.js only-dev"]);
});

void test("a peer dependency that is also a devDependency is not reported in a TypeScript file either", async (t) => {
  const { res } = await cruise(t, {
    "package.json": JSON.stringify({
      name: "plugin",
      version: "1.0.0",
      main: "src/index.ts",
      peerDependencies: { eslint: "*" },
      devDependencies: { eslint: "*" },
    }),
    "src/index.ts":
      "import eslint from 'eslint';\nexport const rule: unknown = eslint;\n",
    ...installed("eslint"),
  });

  assert.deepEqual(devImports(res), []);
});

// Q5: TypeScript files reach dependency-cruiser.
void test("a circular import between two TypeScript files is one Finding that names both", async (t) => {
  const { res, targets } = await cruise(t, {
    "package.json": '{"name":"x","version":"1.0.0","main":"src/a.ts"}',
    "src/a.ts":
      "import { b } from './b.ts';\nexport const a: number = b + 1;\n",
    "src/b.ts": "import { a } from './a.ts';\nexport const b: number = a;\n",
  });

  assert.deepEqual(targets, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(cycleMembers(res), [["src/a.ts", "src/b.ts"]]);
  assert.equal(res.status, "completed");
});

void test("an import that only exists in the types is not followed", async (t) => {
  const { res } = await cruise(t, {
    "package.json": '{"name":"x","version":"1.0.0","main":"src/a.ts"}',
    "src/a.ts":
      "import type { B } from './b.ts';\nexport interface A { b: B }\n",
    "src/b.ts":
      "import type { A } from './a.ts';\nimport { type C } from './c.ts';\nexport interface B { a: A; c: C }\n",
    "src/c.ts": "import { type B } from './b.ts';\nexport type C = B;\n",
  });

  assert.deepEqual(cycleMembers(res), []);
  assert.equal(res.status, "completed");
});

void test("files with the extensions .mts, .cts and .tsx are read", async (t) => {
  const { res, targets } = await cruise(t, {
    "package.json": '{"name":"x","version":"1.0.0","main":"src/m.mts"}',
    "src/m.mts": "import { c } from './c.cts';\nexport const m = c;\n",
    "src/c.cts": "import { m } from './m.mts';\nexport const c = m;\n",
    "src/q.tsx":
      "import { r } from './r.tsx';\nexport const q = <div>{r}</div>;\n",
    "src/r.tsx":
      "import { q } from './q.tsx';\nexport const r = <p>{String(q)}</p>;\n",
  });

  assert.deepEqual(targets, [
    "src/c.cts",
    "src/m.mts",
    "src/q.tsx",
    "src/r.tsx",
  ]);
  assert.deepEqual(cycleMembers(res), [
    ["src/c.cts", "src/m.mts"],
    ["src/q.tsx", "src/r.tsx"],
  ]);
});

void test("a devDependency in a TypeScript test file is not production code, also when no entry point is known", async (t) => {
  const { res } = await cruise(t, {
    "package.json": JSON.stringify({
      name: "x",
      version: "1.0.0",
      devDependencies: { "test-kit": "1.0.0" },
    }),
    "src/lib.ts": "export const lib: number = 1;\n",
    "test/lib.test.ts":
      "import { lib } from '../src/lib.ts';\nimport kit from 'test-kit';\nexport const t: unknown = [lib, kit];\n",
    ...installed("test-kit"),
  });

  assert.deepEqual(devImports(res), []);
});

// A TypeScript file that the parser cannot read to the end is named, and the
// Check is partial: what it imports is not in the graph.
void test("a TypeScript file that dependency-cruiser cannot parse ends the Check partial and is named", async (t) => {
  const { res } = await cruise(t, {
    "package.json": '{"name":"x","version":"1.0.0","main":"src/a.ts"}',
    "src/a.ts": "import { b } from './b.ts';\nexport const a = b;\n",
    "src/b.ts": "import { a } from './a.ts';\nexport const b = a;\n",
    "src/broken.ts":
      "import { a } from './a.ts';\nexport const broken = (((a +;\n",
  });

  assert.equal(res.status, "partial");
  assert.equal(res.reasonCode, "files_not_parsed");
  const limitation = (res.limitations ?? []).find(
    (l) => l.reason_code === "files_not_parsed",
  );
  assert.ok(limitation, "a Limitation files_not_parsed");
  assert.match(limitation.message, /src\/broken\.ts/);
  assert.doesNotMatch(limitation.message, /src\/a\.ts/);
  assert.deepEqual(
    cycleMembers(res),
    [["src/a.ts", "src/b.ts"]],
    "the files that parse are still read",
  );
});

/** projectFiles reads the files of a folder of testdata/projects. */
function projectFiles(name: string): Record<string, string> {
  const root = join(
    import.meta.dirname,
    "..",
    "..",
    "testdata",
    "projects",
    name,
  );
  const files: Record<string, string> = {};
  for (const rel of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const file = join(root, rel);
    if (statSync(file).isFile()) {
      files[rel] = readFileSync(file, "utf8");
    }
  }
  return files;
}

void test("the test project ts-import-cycle has one cycle, of two files, and the type-only cycle is no cycle", async (t) => {
  const { res, targets } = await cruise(t, projectFiles("ts-import-cycle"));

  assert.deepEqual(targets, [
    "src/customers.ts",
    "src/index.ts",
    "src/orders.ts",
    "src/shapes.ts",
    "src/units.ts",
  ]);
  assert.deepEqual(cycleMembers(res), [["src/customers.ts", "src/orders.ts"]]);
  assert.equal(res.status, "completed", res.reason);
});

void test("the test project plugin-peer-dev has no devDependency finding for its peer dependency", async (t) => {
  const { res } = await cruise(t, {
    ...projectFiles("plugin-peer-dev"),
    ...installed("mocha"),
  });

  assert.deepEqual(devImports(res), []);
});

void test("TypeScript that is only new or unusual is read: it is not named as a file that could not be parsed", async (t) => {
  const { res } = await cruise(t, {
    "package.json": '{"name":"x","version":"1.0.0","main":"src/a.ts"}',
    "src/a.ts": [
      "import { b } from './b.ts';",
      "enum Color { Red = 1, Green }",
      "abstract class Base<T extends object = {}> { abstract run(x: T): void }",
      "export const cfg = { a: 1 } satisfies Record<string, number>;",
      "export function pick<K extends keyof typeof cfg>(k: K): (typeof cfg)[K] { return cfg[k]; }",
      "export const used = [Color.Red, Base, b] as const;",
      "",
    ].join("\n"),
    "src/b.ts": "export const b: bigint = 10n ** 2n;\n",
    "src/shebang.ts": "#!/usr/bin/env node\nexport const x = 1;\n",
  });

  assert.equal(res.status, "completed", res.reason);
  assert.equal(
    (res.limitations ?? []).some((l) => l.reason_code === "files_not_parsed"),
    false,
  );
});
