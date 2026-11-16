// The lockfile Checks on lockfiles as npm writes them (spec 23, X15; ticket
// 18). The three testdata projects have a package-lock.json that npm 11.17.0
// wrote with `npm install --package-lock-only --ignore-scripts` (the notes of
// each project's package.json say what was done before and after), and
// `npm ci` accepts each project. The Checks here are native: they read the
// project folder as the Snapshot and start no container.
//
// A result that the audit lists as a bug is a todo test that states the
// answer the README promises, and names the ticket that fixes it. X1
// (gates-only-for-real-defects 01) and X2 (checks-find-what-they-say 06) are
// fixed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { newRedactor } from "../redact/redact.ts";

import { discover } from "../discovery/discovery.ts";
import { parseLock } from "../lockfile/lockfile.ts";
import type { Finding } from "../resultset/types.ts";
import { impl } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { incompleteLockEntries, sbomLimitations } from "./sbom_generate.ts";

const projects = new URL("../../testdata/projects/", import.meta.url).pathname;

const fileDependency = projects + "lockfile-file-dependency";
const compatibleSpecifier = projects + "lockfile-compatible-specifier";
const longNames = projects + "lockfile-long-names";

function input(dir: string): Input {
  const proj = discover(dir);
  const context = proj.contexts[1];
  assert.equal(context?.package?.path, ".", "the package Context");
  return new Input({
    project: proj,
    context,
    originalPath: "/original",
    snapshotDir: dir,
  });
}

/** run runs a native Check on the package of a fixture, as the engine does. */
async function run(id: string, dir: string): Promise<Result> {
  return impl(id).run(new AbortController().signal, input(dir));
}

/** summary is what a user reads of a Finding: its rule, severity, Gate, place. */
function summary(findings: readonly Finding[] | undefined) {
  return (findings ?? []).map((f) => ({
    rule: f.rule_id,
    severity: f.severity,
    gate: f.gate,
    at: f.locations.map((l) => l.path),
  }));
}

function lockOf(dir: string) {
  return parseLock(readFileSync(dir + "/package-lock.json"));
}

function metricsOf(res: Result): Record<string, number | null> {
  return Object.fromEntries((res.metrics ?? []).map((m) => [m.name, m.value]));
}

// --- what each fixture is: the shapes npm wrote ---

test("lockfile-file-dependency: npm wrote the link below node_modules and the folder of the local package", () => {
  const lock = lockOf(fileDependency);

  assert.deepEqual([...lock.packages.keys()].sort(), [
    "",
    "libs/shared-lib",
    "node_modules/shared-lib",
  ]);
  assert.equal(lock.packages.get("node_modules/shared-lib")?.link, true);
  assert.equal(
    lock.packages.get("node_modules/shared-lib")?.resolved,
    "libs/shared-lib",
  );
  assert.equal(lock.packages.get("libs/shared-lib")?.version, "1.0.0");
  assert.equal(lock.packages.get("libs/shared-lib")?.integrity, "");
});

test("lockfile-compatible-specifier: package.json asks for ranges that the lockfile's root entry does not record, and the locked versions satisfy them", () => {
  const manifest = JSON.parse(
    readFileSync(compatibleSpecifier + "/package.json", "utf8"),
  ) as { dependencies: Record<string, string> };
  const lock = JSON.parse(
    readFileSync(compatibleSpecifier + "/package-lock.json", "utf8"),
  ) as {
    packages: Record<
      string,
      { version?: string; dependencies?: Record<string, string> }
    >;
  };

  assert.deepEqual(manifest.dependencies, {
    "is-number": "^6.0.0",
    "is-odd": "^3.0.1",
  });
  // The root entry still records what package.json said when npm wrote it.
  assert.deepEqual(lock.packages[""]?.dependencies, { "is-odd": "^3.0.0" });
  assert.equal(lock.packages["node_modules/is-odd"]?.version, "3.0.1");
  // is-number is installed at the top for is-odd, and no root entry names it.
  assert.equal(lock.packages["node_modules/is-number"]?.version, "6.0.0");
});

test("lockfile-long-names: the keys of the lockfile are as long as npm allows", () => {
  const keys = [...lockOf(longNames).packages.keys()];
  const names = Object.keys(
    (
      JSON.parse(readFileSync(longNames + "/package.json", "utf8")) as {
        dependencies: Record<string, string>;
      }
    ).dependencies,
  );

  assert.deepEqual(
    names.map((n) => n.length),
    [214, 214],
    "npm's limit for a package name is 214 characters",
  );
  assert.deepEqual(
    keys.map((k) => k.length).sort((a, b) => a - b),
    [0, 22, 227, 227],
  );
  for (const n of names) {
    assert.ok(keys.includes("node_modules/" + n), n.slice(0, 20));
  }
});

// --- package.manifest ---

test("package.manifest gives no Finding for a lockfile with a local file: dependency", async () => {
  const res = await run("package.manifest", fileDependency);

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(summary(res.findings), []);
});

test("package.manifest gives no Finding for lockfile keys of 227 characters", async () => {
  const res = await run("package.manifest", longNames);

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(summary(res.findings), []);
});

test("package.manifest gives no Gate for a specifier that the locked version still satisfies, because npm ci accepts the lockfile", async () => {
  const res = await run("package.manifest", compatibleSpecifier);

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(summary(res.findings), []);
});

// --- security.integrity ---

test("security.integrity finds nothing in registry packages with long names and in the compatible lockfile", async () => {
  for (const dir of [longNames, compatibleSpecifier]) {
    const res = await run("security.integrity", dir);

    assert.equal(res.status, "completed", res.reason);
    assert.deepEqual(summary(res.findings), [], dir);
  }
});

test("security.integrity reports a local file: dependency as dependency-file at its line in package.json and has no missing-hash warning for the folder", async () => {
  const res = await run("security.integrity", fileDependency);

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(summary(res.findings), [
    {
      rule: "dependency-file",
      severity: "warning",
      gate: false,
      at: ["package.json"],
    },
  ]);
  const line = (res.findings ?? [])[0]?.locations[0]?.start?.line ?? 0;
  const text = readFileSync(fileDependency + "/package.json", "utf8").split(
    "\n",
  )[line - 1];
  assert.ok(text?.includes('"shared-lib": "file:libs/shared-lib"'), text);
});

// --- security.licenses ---

test("security.licenses counts the registry packages of the compatible and the long-name lockfile", async () => {
  const compatible = await run("security.licenses", compatibleSpecifier);
  const long = await run("security.licenses", longNames);

  assert.deepEqual(metricsOf(compatible), { "license:MIT": 2 });
  assert.deepEqual(metricsOf(long), { "license:MIT": 3 });
});

test("security.licenses does not count the folder of a local package among the downloaded packages and lists it under local packages", async () => {
  const res = await run("security.licenses", fileDependency);

  assert.equal(res.status, "completed", res.reason);
  const downloaded = Object.entries(metricsOf(res)).filter(([name]) =>
    name.startsWith("license:"),
  );
  assert.deepEqual(downloaded, []);
  assert.deepEqual(metricsOf(res), { local_packages: 1 });
});

// --- package.install-scripts ---

test("package.install-scripts counts no install script and no policy in any of the three lockfiles", async () => {
  for (const dir of [fileDependency, compatibleSpecifier, longNames]) {
    const res = await run("package.install-scripts", dir);

    assert.equal(res.status, "completed", res.reason);
    assert.deepEqual(summary(res.findings), [], dir);
    assert.deepEqual(
      metricsOf(res),
      { install_scripts: 0, allow_scripts_policy: 0 },
      dir,
    );
  }
});

// --- sbom.generate: the rule of the Check for entries it cannot complete ---

test("sbom.generate counts no incomplete component in any of the three lockfiles: the folder of a local package is not a download", () => {
  for (const dir of [fileDependency, compatibleSpecifier, longNames]) {
    const lock = lockOf(dir);

    assert.deepEqual(incompleteLockEntries(lock), [0, []], dir);
    assert.deepEqual(
      sbomLimitations(newRedactor(), lock, "package-lock.json"),
      [],
      dir,
    );
  }
});
