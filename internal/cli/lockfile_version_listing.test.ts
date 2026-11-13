// Seam A without a Docker daemon: list-checks reads the lockfile version, so
// the lockfile Checks of a package with a lockfile of version 1 show
// `unsupported` before the Run, with the words the Run gives (spec 19, X14).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

/** lockfileChecks are the Checks that read the lockfile of a package on the host and end unsupported for a lockfile they cannot read. */
const lockfileChecks = [
  "security.integrity",
  "security.licenses",
  "package.install-scripts",
  "security.dependencies",
  "deps.outdated",
  "deps.deprecated",
  "sbom.generate",
];

const files = {
  "package.json": JSON.stringify({
    name: "demo",
    version: "1.0.0",
    private: true,
    dependencies: { "is-odd": "^3.0.0" },
  }),
  "package-lock.json": JSON.stringify({
    name: "demo",
    version: "1.0.0",
    lockfileVersion: 1,
    requires: true,
    dependencies: {
      "is-odd": {
        version: "3.0.1",
        resolved: "https://registry.npmjs.org/is-odd/-/is-odd-3.0.1.tgz",
        integrity: "sha512-" + "a".repeat(86) + "==",
      },
    },
  }),
  "index.js": "module.exports = 1;\n",
};

test("list-checks shows the lockfile Checks of a package with a version 1 lockfile as unsupported, with the reason of the Run", async (t) => {
  const dir = projectWith(t, files);

  const l = await listChecksJSON(t, dir, "--format", "json");
  const run = await standInRun(t, [
    "test",
    dir,
    "--only",
    lockfileChecks.join(","),
  ]);

  for (const id of lockfileChecks) {
    const c = run.report.checks.find((e) => e.check_id === id);
    assert.equal(c?.status, "unsupported", `${id}: ${reasonOf(run, id)}`);
    assert.equal(c.reason_code, "lockfile_version_unsupported", id);
    const [applicability, reason] = applicabilityAt(l, id, "package");
    assert.equal(applicability, "applicable", id);
    assert.equal(reason, "unsupported: " + reasonOf(run, id), id);
  }
  assert.equal(
    reasonOf(run, "security.integrity"),
    "package-lock.json: lockfileVersion 1 (npm 6 and older) is not supported, only versions 2 and 3",
  );
});

test("list-checks shows a lockfile of version 2 or 3, or one it cannot read the version of, as before", async (t) => {
  for (const [name, lock] of [
    ["version 3", '{"lockfileVersion": 3, "packages": {"": {}}}'],
    ["version 2", '{"lockfileVersion": 2, "packages": {"": {}}}'],
    ["no version", '{"packages": {"": {}}}'],
    ["broken", "{"],
  ] as const) {
    const dir = projectWith(t, { ...files, "package-lock.json": lock });

    const l = await listChecksJSON(t, dir, "--format", "json");

    for (const id of lockfileChecks) {
      const [, reason] = applicabilityAt(l, id, "package");
      assert.equal(reason, "", `${name}: ${id}`);
    }
  }
});
