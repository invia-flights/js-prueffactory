// The invariant of spec 18 (X1), with a real Docker daemon and the public npm
// registry: for every lockfile test project, package.manifest has a lockfile
// Gate exactly when `npm ci` refuses the lockfile. package.install runs the
// real `npm ci`; its Gate `lockfile-out-of-sync` is npm's refusal. The tests
// read the lockfile projects of testdata/projects and three variants that the
// test writes. Serial because package.install uses the shared npm cache volume.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import { findingsOf, full, oneExecution } from "./suites.testutil.ts";

const manifest = "package.manifest";
const install = "package.install";
const lockfileRules = new Set([
  "lockfile-specifier-mismatch",
  "lockfile-missing-dependency",
]);

/** judged says what package.manifest and the real `npm ci` made of a project. */
async function judged(
  t: TestContext,
  dir: string,
): Promise<{
  manifestGate: boolean;
  npmRefuses: boolean;
  changedWarning: boolean;
  stderr: string;
}> {
  const r = await realRun(t, ["test", dir, "--only", `${manifest},${install}`]);
  const s = full(r);
  assert.equal(oneExecution(s, manifest).status, "completed", r.stderr);
  const manifestGate = findingsOf(s, manifest).some(
    (f) => f.gate && lockfileRules.has(f.rule_id ?? ""),
  );
  const changedWarning = findingsOf(s, manifest).some(
    (f) => !f.gate && f.rule_id === "lockfile-specifier-changed",
  );
  const npmRefuses = findingsOf(s, install).some(
    (f) => f.rule_id === "lockfile-out-of-sync",
  );
  if (!npmRefuses) {
    // npm ci either installed the project or failed for another reason; the
    // invariant is about its refusal of the lockfile only, but a failure of
    // another kind would hide one.
    assert.equal(oneExecution(s, install).outcome, "passed", r.stderr);
  }
  assertNothingLeft(r);
  return { manifestGate, npmRefuses, changedWarning, stderr: r.stderr };
}

function edit(
  dir: string,
  file: string,
  change: (doc: Record<string, unknown>) => void,
): void {
  const path = join(dir, file);
  const doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  change(doc);
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
}

const projects: [project: string, refused: boolean][] = [
  ["lockfile-mismatch", true],
  ["lockfile-compatible-specifier", false],
  ["lockfile-file-dependency", false],
  ["lockfile-long-names", false],
];

for (const [project, refused] of projects) {
  test(`${project}: package.manifest has a lockfile Gate exactly when npm ci refuses the lockfile`, async (t) => {
    const got = await judged(t, copyProject(t, project));
    assert.equal(got.npmRefuses, refused, "what npm ci did");
    assert.equal(got.manifestGate, got.npmRefuses, "package.manifest");
  });
}

test("a range that the locked version does not satisfy: both refuse", async (t) => {
  const dir = copyProject(t, "lockfile-compatible-specifier");
  edit(dir, "package.json", (doc) => {
    doc.dependencies = { "is-number": "^6.0.0", "is-odd": "^4.0.0" };
  });
  const got = await judged(t, dir);
  assert.equal(got.npmRefuses, true, "what npm ci did");
  assert.equal(got.manifestGate, true, "package.manifest");
});

test("a dependency for which the lockfile installs nothing: both refuse", async (t) => {
  const dir = copyProject(t, "lockfile-compatible-specifier");
  edit(dir, "package.json", (doc) => {
    doc.dependencies = {
      "is-number": "^6.0.0",
      "is-odd": "^3.0.1",
      "is-even": "^1.0.0",
    };
  });
  const got = await judged(t, dir);
  assert.equal(got.npmRefuses, true, "what npm ci did");
  assert.equal(got.manifestGate, true, "package.manifest");
});

test("a range with an x, a hyphen and an alternative that the locked version satisfies: neither refuses", async (t) => {
  const dir = copyProject(t, "lockfile-compatible-specifier");
  edit(dir, "package.json", (doc) => {
    doc.dependencies = { "is-number": "6.x", "is-odd": "2 - 3.5 || ^9" };
  });
  const got = await judged(t, dir);
  assert.equal(got.npmRefuses, false, "what npm ci did");
  assert.equal(got.manifestGate, false, "package.manifest");
});

// Ticket 02 of spec 18 (specifiers the tool cannot judge). NOT YET RUN: the
// session that wrote these tests had no Docker daemon. Whoever runs them first
// records below, next to each test, what `npm ci` did. Where npm refuses a
// lockfile that package.manifest lets pass with the warning
// lockfile-specifier-changed, the ticket keeps the warning: the tool cannot
// prove the refusal.

test("an alias whose target is another package than the locked one: both refuse", async (t) => {
  // npm ci: not recorded yet. The lockfile installs is-number 6.0.0 at
  // node_modules/is-number with no `name`, so an alias to is-odd cannot match.
  const dir = copyProject(t, "lockfile-compatible-specifier");
  edit(dir, "package.json", (doc) => {
    doc.dependencies = { "is-number": "npm:is-odd@^3.0.0", "is-odd": "^3.0.1" };
  });
  const got = await judged(t, dir);
  assert.equal(got.npmRefuses, true, "what npm ci did");
  assert.equal(got.manifestGate, true, "package.manifest");
});

test("a dist-tag: package.manifest gives no Gate, as npm treats any locked version as fitting", async (t) => {
  // npm ci: not recorded yet.
  const dir = copyProject(t, "lockfile-compatible-specifier");
  edit(dir, "package.json", (doc) => {
    doc.dependencies = { "is-number": "latest", "is-odd": "^3.0.1" };
  });
  const got = await judged(t, dir);
  assert.equal(got.manifestGate, false, "package.manifest");
  assert.equal(got.changedWarning, false, "package.manifest warning");
});

test("a file specifier that now points to another folder: a warning and no Gate", async (t) => {
  // npm ci: not recorded yet. If npm refuses this lockfile, the warning stays
  // and this test must not require the refusal either way.
  const dir = copyProject(t, "lockfile-file-dependency");
  mkdirSync(join(dir, "libs", "other-lib"), { recursive: true });
  writeFileSync(
    join(dir, "libs", "other-lib", "package.json"),
    JSON.stringify({ name: "shared-lib", version: "2.0.0", license: "MIT" }),
  );
  edit(dir, "package.json", (doc) => {
    doc.dependencies = { "shared-lib": "file:libs/other-lib" };
  });
  const r = await realRun(t, ["test", dir, "--only", manifest]);
  const s = full(r);
  const got = findingsOf(s, manifest).filter((f) =>
    (f.rule_id ?? "").startsWith("lockfile-"),
  );
  assert.deepEqual(
    got.map((f) => [f.rule_id, f.gate]),
    [["lockfile-specifier-changed", false]],
    r.stderr,
  );
  assertNothingLeft(r);
});
