// Seam A with the stand-in docker: a registry answer counts only for the
// package the lockfile locks (spec checks-find-what-they-say, X7, X17). The
// stand-in answers the registry-data container with what the script prints;
// the script itself is tested at its own seam in
// internal/checks/registry_script.test.ts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const lock = JSON.stringify({
  name: "demo",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": {
      name: "demo",
      version: "1.0.0",
      dependencies: {
        "acme-internal-tools": "2.3.1",
        mirrored: "1.0.0",
        "@broken/widgets": "1.0.0",
        plain: "1.0.0",
      },
    },
    "node_modules/acme-internal-tools": {
      version: "2.3.1",
      resolved:
        "https://npm.acme-private.example/acme-internal-tools/-/acme-internal-tools-2.3.1.tgz",
      integrity: "sha512-" + "a".repeat(86) + "==",
    },
    "node_modules/mirrored": {
      version: "1.0.0",
      resolved:
        "https://Mirror.Example.test:8443/mirrored/-/mirrored-1.0.0.tgz",
      integrity: "sha512-" + "b".repeat(86) + "==",
    },
    "node_modules/@broken/widgets": {
      version: "1.0.0",
      resolved:
        "https://registry.npmjs.org/@broken/widgets/-/widgets-1.0.0.tgz",
      integrity: "sha512-" + "c".repeat(86) + "==",
    },
    "node_modules/plain": { version: "1.0.0" },
  },
});

function project(t: TestContext): string {
  const dir = tempDir(t);
  writeFiles(dir, {
    "index.js": "module.exports = 1;\n",
    "package.json": JSON.stringify({
      name: "demo",
      version: "1.0.0",
      private: true,
      dependencies: {
        "acme-internal-tools": "2.3.1",
        mirrored: "1.0.0",
        "@broken/widgets": "1.0.0",
        plain: "1.0.0",
      },
    }),
    "package-lock.json": lock,
  });
  return dir;
}

/** answer is what the script prints for this project in the test. */
const answer = JSON.stringify({
  fetched_at: "2026-11-13T10:00:00.000Z",
  packages: [
    {
      name: "@broken/widgets",
      status: "unknown",
      registry: "",
      error: "registry_url_invalid",
    },
    {
      name: "acme-internal-tools",
      status: "unknown",
      registry: "registry.npmjs.org",
      error: "not_the_locked_package",
      not_locked: ["2.3.1"],
    },
    {
      name: "mirrored",
      status: "ok",
      registry: "registry.npmjs.org",
      latest: "1.0.0",
      latest_deprecated: "",
      versions: {
        "1.0.0": {
          deprecated: "moved to a scoped name",
          published: "2020-01-01T00:00:00.000Z",
        },
      },
    },
    {
      name: "plain",
      status: "ok",
      registry: "registry.npmjs.org",
      latest: "1.0.0",
      latest_deprecated: "",
      versions: { "1.0.0": { deprecated: "", published: "" } },
    },
  ],
});

const registryContainer = {
  match: { cmd: "registry-data.js" },
  stdout: answer,
};

test("the input of the registry-data script carries the integrity hash and the resolved host of every locked version", async (t) => {
  const r = await standInRun(
    t,
    ["test", project(t), "--only", "deps.deprecated"],
    { containers: [registryContainer] },
  );

  const inputs = r.docker.copiedIn("registry-", "/registry/input.json");
  assert.equal(inputs.size, 1, r.stderr);
  const input = JSON.parse([...inputs.values()][0] ?? "") as {
    packages: {
      name: string;
      locked: { version: string; integrity: string; resolved_host: string }[];
    }[];
  };
  assert.deepEqual(
    input.packages.map((p) => [p.name, p.locked]),
    [
      [
        "@broken/widgets",
        [
          {
            version: "1.0.0",
            integrity: "sha512-" + "c".repeat(86) + "==",
            resolved_host: "registry.npmjs.org",
          },
        ],
      ],
      [
        "acme-internal-tools",
        [
          {
            version: "2.3.1",
            integrity: "sha512-" + "a".repeat(86) + "==",
            resolved_host: "npm.acme-private.example",
          },
        ],
      ],
      [
        "mirrored",
        [
          {
            version: "1.0.0",
            integrity: "sha512-" + "b".repeat(86) + "==",
            resolved_host: "mirror.example.test:8443",
          },
        ],
      ],
      ["plain", [{ version: "1.0.0", integrity: "", resolved_host: "" }]],
    ],
  );
});

test("deps.deprecated names a package that is not the locked one under its own sentence, and an answer for the mirror's package counts", async (t) => {
  const r = await standInRun(
    t,
    ["test", project(t), "--only", "deps.deprecated"],
    { containers: [registryContainer] },
  );

  const e = r.report.checks.find((c) => c.check_id === "deps.deprecated");
  assert.equal(e?.status, "completed", r.stderr);
  const own = r.report.limitations.filter(
    (l) => l.check_id === "deps.deprecated",
  );
  assert.ok(own.every((l) => l.reason_code === "registry_unknown_packages"));
  assert.deepEqual(own.map((l) => l.message).sort(), [
    "1 package of the lockfile with a registry setting in the project's .npmrc that is no http or https URL, so nothing is known about it: `@broken/widgets`",
    "1 package of the lockfile with no listing of the locked version and integrity hash at the registry that was asked, so nothing is known about it: `acme-internal-tools`",
  ]);
  const found = r.report.findings
    .filter((f) => f.check_id === "deps.deprecated")
    .map((f) => (f as unknown as { actual: string }).actual);
  assert.deepEqual(found, ["mirrored 1.0.0"], "the mirror's answer counts");
});

test("deps.outdated gives both causes their sentence for a direct dependency", async (t) => {
  const r = await standInRun(
    t,
    ["test", project(t), "--only", "deps.outdated"],
    { containers: [registryContainer] },
  );

  const e = r.report.checks.find((c) => c.check_id === "deps.outdated");
  assert.equal(e?.status, "completed", r.stderr);
  const own = r.report.limitations.filter(
    (l) => l.check_id === "deps.outdated",
  );
  assert.deepEqual(own.map((l) => l.message).sort(), [
    "1 package of the lockfile with a registry setting in the project's .npmrc that is no http or https URL, so nothing is known about it: `@broken/widgets`",
    "1 package of the lockfile with no listing of the locked version and integrity hash at the registry that was asked, so nothing is known about it: `acme-internal-tools`",
  ]);
});

test("a registry that answers a package with another locked identity does not block the Checks", async (t) => {
  const refused = JSON.stringify({
    fetched_at: "2026-11-13T10:00:00.000Z",
    packages: [
      "@broken/widgets",
      "acme-internal-tools",
      "mirrored",
      "plain",
    ].map((name) => ({
      name,
      status: "unknown",
      registry: "registry.npmjs.org",
      error: "not_the_locked_package",
      not_locked: ["1.0.0", "2.3.1"],
    })),
  });

  const r = await standInRun(
    t,
    ["test", project(t), "--only", "deps.deprecated"],
    { containers: [{ match: { cmd: "registry-data.js" }, stdout: refused }] },
  );

  const e = r.report.checks.find((c) => c.check_id === "deps.deprecated");
  assert.equal(e?.status, "completed", "the registry did answer");
});

test("a version the answer lists as not the locked one is no deprecation and no outdated row, and its package is unknown", async (t) => {
  const partial = JSON.stringify({
    fetched_at: "2026-11-13T10:00:00.000Z",
    packages: [
      {
        name: "plain",
        status: "ok",
        registry: "registry.npmjs.org",
        latest: "9.0.0",
        latest_deprecated: "",
        not_locked: ["1.0.0"],
        versions: {
          "1.0.0": { deprecated: "from another package", published: "" },
        },
      },
      {
        name: "mirrored",
        status: "ok",
        registry: "registry.npmjs.org",
        latest: "1.0.0",
        latest_deprecated: "",
        versions: { "1.0.0": { deprecated: "", published: "" } },
      },
    ],
  });

  const r = await standInRun(
    t,
    ["test", project(t), "--only", "deps.deprecated,deps.outdated"],
    { containers: [{ match: { cmd: "registry-data.js" }, stdout: partial }] },
  );

  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "deps.deprecated"),
    [],
  );
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "deps.outdated"),
    [],
    "latest 9.0.0 is the latest of another package",
  );
  for (const id of ["deps.deprecated", "deps.outdated"]) {
    const m = r.report.limitations
      .filter((l) => l.check_id === id)
      .map((l) => l.message)
      .join("\n");
    assert.match(m, /with no listing of the locked version.*`plain`/s, id);
  }
});
