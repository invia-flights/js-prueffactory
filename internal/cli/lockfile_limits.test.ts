// Seam A without a Docker daemon: a lockfile or package.json over 16 MiB is
// not read whole (spec 15, X12). Every Check that reads the lockfile on the
// host ends unsupported with the same reason code and words, the lockfile of
// a package is parsed once per Run, and a lockfile that is a link gets the
// same answer from every Check.
import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { parseCount } from "../lockfile/lockfile.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { watchFileReads } from "../testkit/fileread.testutil.ts";
import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

/** hostLockfileChecks are the Checks that read the lockfile of a package on the host. */
const hostLockfileChecks = [
  "package.manifest",
  "security.integrity",
  "security.licenses",
  "package.install-scripts",
  "security.dependencies",
  "deps.outdated",
  "deps.deprecated",
  "sbom.generate",
];
/** all of them but package.manifest, which still examines package.json. */
const unsupportedChecks = hostLockfileChecks.filter(
  (id) => id !== "package.manifest",
);

const manifest = JSON.stringify({
  name: "demo",
  version: "1.0.0",
  private: true,
  scripts: { test: "mocha" },
  devDependencies: { mocha: "^10.0.0" },
});

/** lockfileOf is a valid version 3 lockfile padded with white space to about size bytes. */
function lockfileOf(size: number): string {
  const doc = JSON.stringify(
    {
      name: "demo",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: "demo",
          version: "1.0.0",
          devDependencies: { mocha: "^10.0.0" },
        },
        "node_modules/mocha": {
          version: "10.0.0",
          resolved: "https://registry.npmjs.org/mocha/-/mocha-10.0.0.tgz",
          integrity: "sha512-" + "a".repeat(86) + "==",
          dev: true,
        },
      },
    },
    null,
    2,
  );
  return doc + "\n" + " ".repeat(Math.max(0, size - doc.length - 1));
}

const mib17 = 17 << 20;
/** cap is the size above which a file is not read; no reader gets more than that in one read. */
const cap = 16 << 20;

function pad(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t);
  writeFiles(dir, { "index.js": "module.exports = 1;\n", ...files });
  return dir;
}

test("every Check that reads the lockfile on the host ends unsupported with lockfile_too_large when it is over 16 MiB, and package.install still runs", async (t) => {
  const dir = pad(t, {
    "package.json": manifest,
    "package-lock.json": lockfileOf(mib17),
  });

  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    [...hostLockfileChecks, "package.install"].join(","),
  ]);

  for (const id of unsupportedChecks) {
    const c = r.report.checks.find((e) => e.check_id === id);
    assert.ok(c, `${id} is not in the Report: ${r.stderr}`);
    assert.equal(c.status, "unsupported", `${id}: ${reasonOf(r, id)}`);
    assert.equal(c.reason_code, "lockfile_too_large", id);
    assert.equal(reasonOf(r, id), "the lockfile is larger than 16 MiB", id);
  }
  // package.manifest still reads package.json, and says what it left out.
  const m = r.report.checks.find((e) => e.check_id === "package.manifest");
  assert.equal(m?.status, "partial");
  assert.equal(m.reason_code, "lockfile_too_large");
  const install = r.report.checks.find((e) => e.check_id === "package.install");
  assert.equal(install?.status, "completed", r.stderr);
});

test("list-checks shows the lockfile Checks of a package with a lockfile over 16 MiB as unsupported, and package.install as before", async (t) => {
  const dir = projectWith(t, {
    "package.json": manifest,
    "package-lock.json": lockfileOf(mib17),
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  for (const id of unsupportedChecks) {
    const [a, reason] = applicabilityAt(l, id, "package");
    assert.equal(a, "applicable", id);
    assert.equal(reason, "unsupported: the lockfile is larger than 16 MiB", id);
  }
  const [a, reason] = applicabilityAt(l, "package.install", "package");
  assert.equal(a, "applicable");
  assert.equal(reason, "");
});

test("a package.json over 16 MiB makes its package unsupported and no reader loads it whole", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      name: "demo",
      x: "a".repeat(mib17),
      scripts: { test: "mocha" },
    }),
    "package-lock.json": lockfileOf(1000),
  });
  const reads = watchFileReads(t, "package.json");

  const l = await listChecksJSON(t, dir, "--format", "json");

  const [a, reason] = applicabilityAt(l, "package.install", "package");
  assert.equal(a, "applicable");
  assert.equal(reason, "unsupported: package.json is larger than 16 MiB");
  assert.ok(
    reads.largestRead() < cap,
    `a reader loaded ${String(reads.largestRead())} bytes of package.json`,
  );
});

test("a package.json over 16 MiB is not loaded whole by a Run either, and the lockfile Checks say why they did not run", async (t) => {
  const dir = pad(t, {
    "package.json": JSON.stringify({
      name: "demo",
      x: "a".repeat(mib17),
    }),
    "package-lock.json": lockfileOf(1000),
  });
  const reads = watchFileReads(t, "package.json");

  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    hostLockfileChecks.join(","),
  ]);

  assert.ok(
    reads.largestRead() < cap,
    `a reader loaded ${String(reads.largestRead())} bytes of package.json`,
  );
  for (const id of hostLockfileChecks) {
    const c = r.report.checks.find((e) => e.check_id === id);
    assert.ok(c, id);
    assert.equal(c.status, "unsupported", `${id}: ${reasonOf(r, id)}`);
    assert.equal(c.reason_code, "manifest_too_large", id);
    assert.equal(reasonOf(r, id), "package.json is larger than 16 MiB", id);
  }
});

test("a Run of all lockfile Checks parses the lockfile of a package once, and two packages cost two parses", async (t) => {
  const dir = pad(t, {
    "package.json": manifest,
    "package-lock.json": lockfileOf(2000),
  });

  const before = parseCount.lockfiles;
  const one = await standInRun(t, [
    "test",
    dir,
    "--only",
    hostLockfileChecks.join(","),
  ]);

  for (const id of hostLockfileChecks) {
    assert.ok(
      one.report.checks.some((e) => e.check_id === id),
      id,
    );
  }
  assert.equal(parseCount.lockfiles - before, 1);

  const two = pad(t, {
    "package.json": manifest,
    "package-lock.json": lockfileOf(2000),
    "sub/package.json": manifest,
    "sub/package-lock.json": lockfileOf(3000),
  });
  const beforeTwo = parseCount.lockfiles;
  await standInRun(t, ["test", two, "--only", hostLockfileChecks.join(",")]);
  assert.equal(parseCount.lockfiles - beforeTwo, 2);
});

test("a lockfile that is a link inside the project is read like the file it names", async (t) => {
  // Spec 21 (finding E1): the one reader follows a link that stays inside the
  // project, so no Check calls the lockfile unreadable.
  const dir = pad(t, { "package.json": manifest });
  writeFileSync(join(dir, "real-lock.json"), lockfileOf(2000));
  symlinkSync("real-lock.json", join(dir, "package-lock.json"));

  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    hostLockfileChecks.join(","),
  ]);

  for (const id of unsupportedChecks) {
    const c = r.report.checks.find((e) => e.check_id === id);
    assert.ok(c, id);
    assert.notEqual(c.reason_code, "lockfile_unreadable", id);
  }
});

test("a lockfile that is a link to nothing gets the same answer from every Check that reads it", async (t) => {
  const dir = pad(t, { "package.json": manifest });
  symlinkSync("missing-lock.json", join(dir, "package-lock.json"));

  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    hostLockfileChecks.join(","),
  ]);

  const reasons = new Set<string>();
  for (const id of unsupportedChecks) {
    const c = r.report.checks.find((e) => e.check_id === id);
    assert.ok(c, id);
    assert.equal(c.status, "unsupported", `${id}: ${reasonOf(r, id)}`);
    assert.equal(c.reason_code, "lockfile_unreadable", id);
    reasons.add(reasonOf(r, id));
  }
  assert.deepEqual(
    [...reasons],
    [
      "package-lock.json is a symbolic link or not a regular file, which the Checks do not follow",
    ],
  );
  const m = r.report.checks.find((e) => e.check_id === "package.manifest");
  assert.equal(m?.status, "partial");
  assert.equal(m.reason_code, "lockfile_unreadable");
});
