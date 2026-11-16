// Seam A without a Docker daemon: a package with Biome 1.x gets `unsupported`
// with the reason code `biome_version_unsupported` before the Run (list-checks
// reads the version from the lockfile) and in the Run, so that a reader that
// no test covers never produces Findings for it (spec 22, ticket 19, L14).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

/** biomeFiles is an invented package that locks Biome at the given version. */
function biomeFiles(version: string): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "demo",
      version: "1.0.0",
      private: true,
      devDependencies: { "@biomejs/biome": version },
    }),
    "package-lock.json": JSON.stringify({
      name: "demo",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: "demo",
          version: "1.0.0",
          devDependencies: { "@biomejs/biome": version },
        },
        "node_modules/@biomejs/biome": {
          version,
          resolved: `https://registry.npmjs.org/@biomejs/biome/-/biome-${version}.tgz`,
          integrity: "sha512-" + "a".repeat(86) + "==",
          dev: true,
          license: "MIT OR Apache-2.0",
        },
      },
    }),
    "biome.json": "{}\n",
    "index.js": "var a = 1;\n",
  };
}

const reason =
  "the package uses Biome 1.9.4; the reader of Biome's JSON report is tested for Biome 2.x only, so Biome 1.x is not supported";

test("list-checks and the Run show lint.existing of a package with Biome 1.x as unsupported, with the version", async (t) => {
  const dir = projectWith(t, biomeFiles("1.9.4"));

  const l = await listChecksJSON(t, dir, "--format", "json");
  const run = await standInRun(t, ["test", dir, "--only", "lint.existing"]);

  const c = run.report.checks.find((e) => e.check_id === "lint.existing");
  assert.equal(c?.status, "unsupported", reasonOf(run, "lint.existing"));
  assert.equal(c.reason_code, "biome_version_unsupported");
  assert.equal(reasonOf(run, "lint.existing"), reason);
  const [applicability, listed] = applicabilityAt(
    l,
    "lint.existing",
    "package",
  );
  assert.equal(applicability, "applicable");
  assert.equal(listed, "unsupported: " + reason);
});

test("list-checks shows lint.existing of a package with Biome 2.x as before", async (t) => {
  const dir = projectWith(t, biomeFiles("2.6.4"));

  const l = await listChecksJSON(t, dir, "--format", "json");

  const [applicability, listed] = applicabilityAt(
    l,
    "lint.existing",
    "package",
  );
  assert.equal(applicability, "applicable");
  assert.equal(listed, "");
});
