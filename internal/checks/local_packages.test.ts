// A local package in the lockfile is a local package for the lockfile Checks
// (checks-find-what-they-say 06, X2). The scenario is the test project
// local-file-dependency; the table below runs the Checks over lockfiles that
// hold each class of entry and the hostile shapes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import type { Finding } from "../resultset/types.ts";
import { impl, writeTree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { incompleteLockEntries } from "./sbom_generate.ts";
import { parseLock } from "../lockfile/lockfile.ts";

const projects = new URL("../../testdata/projects/", import.meta.url).pathname;
const localFileDependency = projects + "local-file-dependency";

async function run(id: string, dir: string): Promise<Result> {
  const proj = discover(dir);
  const context = proj.contexts[1];
  assert.equal(context?.package?.path, ".", "the package Context");
  const res = await impl(id).run(
    new AbortController().signal,
    new Input({
      project: proj,
      context,
      originalPath: "/original",
      snapshotDir: dir,
    }),
  );
  assert.equal(res.status, "completed", res.reason);
  return res;
}

function metrics(res: Result): Record<string, number | null> {
  return Object.fromEntries((res.metrics ?? []).map((m) => [m.name, m.value]));
}

/** lineOf is the 1-based line of the first line of a file that holds text. */
function lineOf(file: string, text: string): number {
  const at = readFileSync(file, "utf8")
    .split("\n")
    .findIndex((l) => l.includes(text));
  assert.notEqual(at, -1, text);
  return at + 1;
}

/** shape is what a user reads of a Finding: rule, severity, Gate, file and line. */
function shape(findings: readonly Finding[] | undefined) {
  return (findings ?? []).map((f) => ({
    rule: f.rule_id,
    severity: f.severity,
    gate: f.gate,
    file: f.locations[0]?.path,
    line: f.locations[0]?.start?.line,
  }));
}

// --- the scenario ---

test("security.integrity reports each local file: dependency as dependency-file at its line of package.json and has no missing-hash warning for the folders", async () => {
  const res = await run("security.integrity", localFileDependency);
  const manifest = localFileDependency + "/package.json";

  assert.deepEqual(shape(res.findings), [
    {
      rule: "dependency-file",
      severity: "warning",
      gate: false,
      file: "package.json",
      line: lineOf(manifest, '"dev-tool": "file:tools/dev-tool"'),
    },
    {
      rule: "dependency-file",
      severity: "warning",
      gate: false,
      file: "package.json",
      line: lineOf(manifest, '"shared-lib": "file:libs/shared-lib"'),
    },
  ]);
  const first = res.findings?.[0];
  assert.ok(first, "a Finding");
  assert.ok(first.message.includes("`node_modules/dev-tool`"), first.message);
  assert.ok(first.message.includes("file:tools/dev-tool"), first.message);
  assert.equal(first.actual, "file:tools/dev-tool");
});

test("security.licenses lists the folders of local packages apart and counts only downloaded packages under a license", async () => {
  const res = await run("security.licenses", localFileDependency);

  assert.deepEqual(metrics(res), { "license:MIT": 2, local_packages: 2 });
  const local = (res.metrics ?? []).find((m) => m.name === "local_packages");
  assert.equal(local?.unit, "packages");
});

test("security.licenses has no local_packages Metric when the lockfile has no local package", async (t) => {
  const dir = writeTree(t, {
    "package.json": '{"name": "x", "version": "1.0.0"}',
    "package-lock.json": lockfile({
      "node_modules/a": registryEntry,
    }),
  });

  assert.deepEqual(metrics(await run("security.licenses", dir)), {
    "license:MIT": 1,
  });
});

test("the SBOM precondition counts no incomplete entry in the local-file-dependency lockfile", () => {
  const lock = parseLock(
    readFileSync(localFileDependency + "/package-lock.json"),
  );

  assert.deepEqual(incompleteLockEntries(lock), [0, []]);
});

// --- each class and the hostile lockfiles, through the Checks' results ---

const registryEntry = {
  version: "1.0.0",
  resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
  integrity: "sha512-x",
  license: "MIT",
};

function lockfile(packages: Record<string, unknown>): string {
  return JSON.stringify(
    { lockfileVersion: 3, packages: { "": { name: "x" }, ...packages } },
    null,
    2,
  );
}

interface Case {
  name: string;
  manifest: Record<string, unknown>;
  packages: Record<string, unknown>;
  /** integrity is the rule and the entry (without node_modules/) of each Finding. */
  integrity: [string, string][];
  /** licenses is what security.licenses counts. */
  licenses: Record<string, number>;
  /** incomplete is the SBOM precondition's count of incomplete entries. */
  incomplete: number;
}

const cases: Case[] = [
  {
    name: "a registry package with its hash",
    manifest: { dependencies: { a: "^1.0.0" } },
    packages: { "node_modules/a": registryEntry },
    integrity: [],
    licenses: { "license:MIT": 1 },
    incomplete: 0,
  },
  {
    name: "a registry package without its hash is downloaded code",
    manifest: { dependencies: { a: "^1.0.0" } },
    packages: {
      "node_modules/a": { version: "1.0.0", license: "MIT" },
    },
    integrity: [["integrity-missing", "a"]],
    licenses: { "license:MIT": 1 },
    incomplete: 1,
  },
  {
    name: "a link and the folder of a local file: dependency",
    manifest: { dependencies: { lib: "file:libs/lib" } },
    packages: {
      "libs/lib": { version: "1.0.0", license: "ISC" },
      "node_modules/lib": { resolved: "libs/lib", link: true },
    },
    integrity: [["dependency-file", "lib"]],
    licenses: { local_packages: 1 },
    incomplete: 0,
  },
  {
    // package.manifest and the others end unsupported for a package.json
    // with a workspaces field, so the folder comes without that field here.
    name: "a workspace-shaped folder has no file: dependency and no missing hash",
    manifest: {},
    packages: {
      "packages/app": { version: "1.0.0", license: "ISC" },
      "node_modules/app": { resolved: "packages/app", link: true },
    },
    integrity: [],
    licenses: { local_packages: 1 },
    incomplete: 0,
  },
  {
    name: "a folder outside the project, written with .. segments",
    manifest: { dependencies: { shared: "file:../shared" } },
    packages: {
      "../shared": { version: "1.0.0" },
      "node_modules/shared": { resolved: "../shared", link: true },
    },
    integrity: [["dependency-file", "shared"]],
    licenses: { local_packages: 1 },
    incomplete: 0,
  },
  {
    name: "a key that climbs out of node_modules names a folder, not a download",
    manifest: {},
    packages: { "node_modules/../evil": { version: "1.0.0" } },
    integrity: [],
    licenses: { local_packages: 1 },
    incomplete: 0,
  },
  {
    name: "a link whose target entry is missing makes no local package and no Finding",
    manifest: { dependencies: { gone: "file:libs/gone" } },
    packages: { "node_modules/gone": { resolved: "libs/gone", link: true } },
    integrity: [],
    licenses: {},
    incomplete: 0,
  },
  {
    name: "a package in the node_modules folder of a local package is downloaded",
    manifest: { dependencies: { lib: "file:libs/lib" } },
    packages: {
      "libs/lib": { version: "1.0.0", license: "ISC" },
      "libs/lib/node_modules/dep": { version: "1.0.0", license: "MIT" },
      "node_modules/lib": { resolved: "libs/lib", link: true },
    },
    integrity: [
      ["integrity-missing", "dep"],
      ["dependency-file", "lib"],
    ],
    licenses: { "license:MIT": 1, local_packages: 1 },
    incomplete: 1,
  },
  {
    name: "a git dependency is downloaded code with its own rule",
    manifest: { dependencies: { g: "git+ssh://git@github.com/acme/g.git" } },
    packages: {
      "node_modules/g": {
        version: "1.0.0",
        resolved:
          "git+ssh://git@github.com/acme/g.git#0123456789abcdef0123456789abcdef01234567",
        license: "MIT",
      },
    },
    integrity: [["dependency-git", "g"]],
    licenses: { "license:MIT": 1 },
    incomplete: 1,
  },
  {
    name: "a tarball URL is downloaded code with its own rule",
    manifest: { dependencies: { u: "https://downloads.example.org/u.tgz" } },
    packages: {
      "node_modules/u": {
        version: "1.0.0",
        resolved: "https://downloads.example.org/u.tgz",
        integrity: "sha512-x",
        license: "MIT",
      },
    },
    integrity: [["dependency-url", "u"]],
    licenses: { "license:MIT": 1 },
    incomplete: 0,
  },
  {
    name: "an entry that a link points at and that downloads from a registry stays downloaded code",
    manifest: { dependencies: { a: "file:packages/b" } },
    packages: {
      "packages/b": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/b/-/b-1.0.0.tgz",
        license: "MIT",
      },
      "node_modules/a": { resolved: "packages/b", link: true },
    },
    integrity: [["integrity-missing", "packages/b"]],
    licenses: { "license:MIT": 1 },
    incomplete: 1,
  },
  {
    name: "an entry below node_modules that a link points at and that downloads stays downloaded code",
    manifest: { dependencies: { a: "file:node_modules/b" } },
    packages: {
      "node_modules/b": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/b/-/b-1.0.0.tgz",
        license: "MIT",
      },
      "node_modules/a": { resolved: "node_modules/b", link: true },
    },
    integrity: [["integrity-missing", "b"]],
    licenses: { "license:MIT": 1 },
    incomplete: 1,
  },
  {
    // npm ci downloads what sits below node_modules; a link in front of it,
    // and a lockfile entry that records no hash, do not make it the project's.
    name: "an entry below node_modules that a link points at and that records no download is still downloaded code",
    manifest: { dependencies: { a: "file:node_modules/b" } },
    packages: {
      "node_modules/b": { version: "1.0.0", license: "MIT" },
      "node_modules/a": { resolved: "node_modules/b", link: true },
    },
    integrity: [["integrity-missing", "b"]],
    licenses: { "license:MIT": 1 },
    incomplete: 1,
  },
  {
    name: "a link that points at a link, or at itself, makes no loop",
    manifest: { dependencies: { a: "file:b" } },
    packages: {
      "node_modules/a": { resolved: "node_modules/b", link: true },
      "node_modules/b": { resolved: "node_modules/a", link: true },
      "node_modules/c": { resolved: "node_modules/c", link: true },
    },
    integrity: [],
    licenses: {},
    incomplete: 0,
  },
];

for (const c of cases) {
  test(`local packages: ${c.name}`, async (t: TestContext) => {
    const dir = writeTree(t, {
      "package.json": JSON.stringify({
        name: "x",
        version: "1.0.0",
        ...c.manifest,
      }),
      "package-lock.json": lockfile(c.packages),
    });

    const integrity = await run("security.integrity", dir);
    assert.deepEqual(
      (integrity.findings ?? [])
        .map((f): [string, string] => [
          f.rule_id ?? "",
          // The message names the entry in backticks first.
          (/^`([^`]*)`/.exec(f.message)?.[1] ?? "")
            .split("node_modules/")
            .pop() ?? "",
        ])
        .sort(),
      [...c.integrity].sort(),
      "security.integrity",
    );
    const licenses = metrics(await run("security.licenses", dir));
    assert.deepEqual(licenses, c.licenses, "security.licenses");
    assert.deepEqual(
      incompleteLockEntries(parseLock(Buffer.from(lockfile(c.packages))))[0],
      c.incomplete,
      "the SBOM precondition",
    );
  });
}

test("security.integrity shows a file: specifier that may hold credentials as a placeholder, and still reports the dependency at its line", async (t) => {
  const dir = writeTree(t, {
    "package.json": [
      "{",
      '  "name": "x",',
      '  "dependencies": {',
      '    "lib": "file:libs/sk_prod_0123456789@lib"',
      "  }",
      "}",
    ].join("\n"),
    "package-lock.json": lockfile({
      "libs/lib": { version: "1.0.0" },
      "node_modules/lib": { resolved: "libs/lib", link: true },
    }),
  });

  const res = await run("security.integrity", dir);

  assert.equal(res.findings?.length, 1);
  const f = res.findings[0];
  assert.ok(f, "a Finding");
  assert.equal(f.locations[0]?.start?.line, 4);
  assert.ok(f.message.includes("(<opaque>)"), f.message);
  assert.ok(!JSON.stringify(f).includes("sk_prod_"), "the secret is not shown");
});

test("security.integrity reports a local file: dependency of a nested package at the line of that package's package.json", async (t) => {
  const dir = writeTree(t, {
    "package.json": '{"name": "root", "private": true}',
    "packages/app/package.json": JSON.stringify(
      { name: "app", dependencies: { lib: "file:../lib" } },
      null,
      2,
    ),
    "packages/app/package-lock.json": lockfile({
      "../lib": { version: "1.0.0" },
      "node_modules/lib": { resolved: "../lib", link: true },
    }),
  });
  const proj = discover(dir);
  const context = proj.contexts.find((c) => c.package?.path === "packages/app");
  assert.ok(context);

  const res = await impl("security.integrity").run(
    new AbortController().signal,
    new Input({
      project: proj,
      context,
      originalPath: "/original",
      snapshotDir: dir,
    }),
  );

  assert.deepEqual(shape(res.findings), [
    {
      rule: "dependency-file",
      severity: "warning",
      gate: false,
      file: "packages/app/package.json",
      line: 4,
    },
  ]);
});
