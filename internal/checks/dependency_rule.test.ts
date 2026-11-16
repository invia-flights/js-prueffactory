// One rule for which lockfile entries are dependencies (code-cleanup 04, X2).
// The steps that read the lockfile (the integrity, licence and install script
// Checks, the registry rows, the advisory scan and the SBOM precondition) ask
// the lockfile module, so a table of the kinds of entry shows what each step
// does with each. A local `file:` dependency, its link, a workspace member, a
// bundled package, an alias, a git package and an optional package that npm did
// not install are the same kind of entry for every step.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { parseLock } from "../lockfile/lockfile.ts";
import { impl, writeTree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { lockedVersions } from "./registry_data.ts";
import { incompleteLockEntries } from "./sbom_generate.ts";
import {
  lockedPackages,
  notCoveredPackages,
  scopeIndex,
} from "./security_dependencies_osv.ts";

const tarball = (name: string, version: string): string =>
  `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;

/** download is the record of a package that npm fetched from the registry. */
const download = (name: string, version: string, extra = {}) => ({
  version,
  resolved: tarball(name, version),
  integrity: "sha512-x",
  license: "MIT",
  hasInstallScript: true,
  ...extra,
});

interface Case {
  name: string;
  manifest: Record<string, unknown>;
  packages: Record<string, unknown>;
  /** integrity is the rule and the entry (without node_modules/) of each Finding. */
  integrity: [string, string][];
  /** licenses is what security.licenses counts. */
  licenses: Record<string, number>;
  /** registry is the name@version rows that the registry Checks ask about. */
  registry: string[];
  /** locked is what the advisory scan expects osv-scanner to see: name@version. */
  locked: string[];
  /** scoped is the entries that give a package its production or development scope. */
  scoped: string[];
  /** notCovered is the entries that the advisory data does not reach. */
  notCovered: string[];
  /** incomplete is the entries the SBOM precondition names. */
  incomplete: string[];
  /** scripts is the entries that package.install-scripts counts. */
  scripts: string[];
}

const cases: Case[] = [
  {
    name: "a registry package",
    manifest: { dependencies: { a: "^1.0.0" } },
    packages: { "node_modules/a": download("a", "1.0.0") },
    integrity: [],
    licenses: { "license:MIT": 1 },
    registry: ["a@1.0.0"],
    locked: ["a@1.0.0"],
    scoped: ["node_modules/a"],
    notCovered: [],
    incomplete: [],
    scripts: ["node_modules/a"],
  },
  {
    name: "the folder entry of a file: dependency and its link",
    manifest: { dependencies: { lib: "file:libs/lib" } },
    packages: {
      "libs/lib": { version: "1.0.0", license: "ISC", hasInstallScript: true },
      "node_modules/lib": { resolved: "libs/lib", link: true },
    },
    integrity: [["dependency-file", "lib"]],
    licenses: { local_packages: 1 },
    registry: [],
    locked: ["libs/lib@1.0.0"],
    scoped: ["libs/lib"],
    notCovered: [],
    incomplete: [],
    scripts: ["libs/lib"],
  },
  {
    name: "a link entry whose target is no entry",
    manifest: { dependencies: { gone: "file:libs/gone" } },
    packages: { "node_modules/gone": { resolved: "libs/gone", link: true } },
    integrity: [],
    licenses: {},
    registry: [],
    locked: [],
    scoped: [],
    notCovered: [],
    incomplete: [],
    scripts: [],
  },
  {
    name: "a workspace member and its link",
    manifest: {},
    packages: {
      "packages/app": { version: "1.0.0", license: "ISC" },
      "node_modules/app": { resolved: "packages/app", link: true },
    },
    integrity: [],
    licenses: { local_packages: 1 },
    registry: [],
    locked: ["packages/app@1.0.0"],
    scoped: ["packages/app"],
    notCovered: [],
    incomplete: [],
    scripts: [],
  },
  {
    name: "a bundled dependency is downloaded with its parent",
    manifest: { dependencies: { p: "^1.0.0" } },
    packages: {
      "node_modules/p": download("p", "1.0.0"),
      "node_modules/p/node_modules/b": download("b", "2.0.0", {
        inBundle: true,
        integrity: "",
        resolved: "",
      }),
    },
    // package.integrity has nothing to say about what the parent ships.
    integrity: [],
    licenses: { "license:MIT": 2 },
    registry: ["b@2.0.0", "p@1.0.0"],
    locked: ["b@2.0.0", "p@1.0.0"],
    scoped: ["node_modules/p", "node_modules/p/node_modules/b"],
    notCovered: [],
    incomplete: ["b@2.0.0"],
    scripts: ["node_modules/p", "node_modules/p/node_modules/b"],
  },
  {
    name: "an alias is the package it names",
    manifest: { dependencies: { alias: "npm:real@2.0.0" } },
    packages: {
      "node_modules/alias": download("real", "2.0.0", { name: "real" }),
    },
    integrity: [],
    licenses: { "license:MIT": 1 },
    registry: ["real@2.0.0"],
    locked: ["real@2.0.0"],
    scoped: ["node_modules/alias"],
    notCovered: [],
    incomplete: [],
    scripts: ["node_modules/alias"],
  },
  {
    name: "a git dependency is downloaded code that the registry knows nothing about",
    manifest: { dependencies: { g: "git+ssh://git@github.com/acme/g.git" } },
    packages: {
      "node_modules/g": {
        version: "1.0.0",
        resolved:
          "git+ssh://git@github.com/acme/g.git#0123456789abcdef0123456789abcdef01234567",
        license: "MIT",
        hasInstallScript: true,
      },
    },
    integrity: [["dependency-git", "g"]],
    licenses: { "license:MIT": 1 },
    registry: [],
    locked: ["g@1.0.0"],
    scoped: ["node_modules/g"],
    notCovered: ["node_modules/g"],
    incomplete: ["g@1.0.0"],
    scripts: ["node_modules/g"],
  },
  {
    name: "an optional package that is not installed is still a locked package",
    manifest: { optionalDependencies: { fsevents: "^2.0.0" } },
    packages: {
      "node_modules/fsevents": download("fsevents", "2.3.3", {
        optional: true,
      }),
    },
    integrity: [],
    licenses: { "license:MIT": 1 },
    registry: ["fsevents@2.3.3"],
    locked: ["fsevents@2.3.3"],
    scoped: ["node_modules/fsevents"],
    notCovered: [],
    incomplete: [],
    scripts: ["node_modules/fsevents"],
  },
];

function lockfile(packages: Record<string, unknown>): string {
  return JSON.stringify(
    { lockfileVersion: 3, packages: { "": { name: "x" }, ...packages } },
    null,
    2,
  );
}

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

for (const c of cases) {
  test(`dependency entries: ${c.name}`, async (t: TestContext) => {
    const dir = writeTree(t, {
      "package.json": JSON.stringify({
        name: "x",
        version: "1.0.0",
        ...c.manifest,
      }),
      "package-lock.json": lockfile(c.packages),
    });
    const lock = parseLock(Buffer.from(lockfile(c.packages)));

    const integrity = await run("security.integrity", dir);
    assert.deepEqual(
      (integrity.findings ?? [])
        .map((f): [string, string] => [
          f.rule_id ?? "",
          (/^`([^`]*)`/.exec(f.message)?.[1] ?? "")
            .split("node_modules/")
            .pop() ?? "",
        ])
        .sort(),
      [...c.integrity].sort(),
      "security.integrity",
    );
    assert.deepEqual(
      Object.fromEntries(
        ((await run("security.licenses", dir)).metrics ?? []).map((m) => [
          m.name,
          m.value,
        ]),
      ),
      c.licenses,
      "security.licenses",
    );
    assert.deepEqual(
      lockedVersions(lock, null).map((r) => `${r.name}@${r.version}`),
      c.registry,
      "the registry Checks",
    );
    assert.deepEqual(
      [...lockedPackages(lock)].sort(),
      c.locked,
      "the advisory scan: packages the scanner must see",
    );
    assert.deepEqual(
      notCoveredPackages(lock),
      c.notCovered,
      "the advisory scan: packages its data does not reach",
    );
    assert.deepEqual(
      [...scopeIndex(lock).values()].flatMap((rows) => rows.map(([k]) => k)),
      c.scoped,
      "the advisory scan: entries that give a package its scope",
    );
    assert.deepEqual(incompleteLockEntries(lock)[1], c.incomplete, "the SBOM");
    assert.deepEqual(
      ((await run("package.install-scripts", dir)).metrics ?? [])
        .filter((m) => m.name.startsWith("install_script:"))
        .map((m) => m.name.slice("install_script:".length))
        .sort(),
      c.scripts,
      "package.install-scripts",
    );
  });
}
