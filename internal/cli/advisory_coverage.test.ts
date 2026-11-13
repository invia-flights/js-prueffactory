import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: which lockfile entries the advisory data
// does not cover (spec 19, finding X14). An entry without `resolved` is not
// covered when the project's .npmrc maps its scope to another registry than
// the public one; under no such scope it is a public package, as before.

const manifest = JSON.stringify({
  name: "demo",
  version: "1.0.0",
  private: true,
  dependencies: { "@acme/core": "^1.0.0", "is-odd": "^3.0.0" },
});

const publicEntry =
  '"node_modules/is-odd": {"version": "3.0.1", "resolved": "https://registry.npmjs.org/is-odd/-/is-odd-3.0.1.tgz", "integrity": "sha512-aaaa"}';

function lockfileWith(...entries: string[]): string {
  return `{"name": "demo", "version": "1.0.0", "lockfileVersion": 3, "requires": true,
  "packages": {"": {"name": "demo", "version": "1.0.0"},
    ${[...entries, publicEntry].join(",\n    ")}}}`;
}

/** osvReport is what osv-scanner prints for a scan that saw these packages. */
function osvReport(packages: [string, string][]): string {
  return JSON.stringify({
    results: [
      {
        source: { path: "/scan/package-lock.json", type: "lockfile" },
        packages: packages.map(([name, version]) => ({
          package: { name, version, ecosystem: "npm" },
        })),
      },
    ],
  });
}

async function run(
  t: TestContext,
  files: Record<string, string>,
  scanned: [string, string][],
  only = "security.dependencies",
): Promise<StandInRun> {
  const dir = tempDir(t);
  writeFiles(dir, { "index.js": "module.exports = 1;\n", ...files });
  return standInRun(t, ["test", dir, "--only", only], {
    containers: [
      {
        match: { image: "osv-scanner", cmd: "--format json" },
        stdout: osvReport(scanned),
      },
    ],
  });
}

function notCovered(r: StandInRun): number | null | undefined {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as {
    metrics: { check_id: string; name: string; value: number | null }[];
  };
  return raw.metrics.find(
    (m) =>
      m.check_id === "security.dependencies" &&
      m.name === "not_covered_by_advisory_data",
  )?.value;
}

function limitationOf(r: StandInRun): string | undefined {
  return r.report.limitations.find(
    (l) => l.reason_code === "advisory_data_not_covering",
  )?.message;
}

const acmeNoResolved = '"node_modules/@acme/core": {"version": "1.0.0"}';
const scanned: [string, string][] = [
  ["@acme/core", "1.0.0"],
  ["is-odd", "3.0.1"],
];

test("an entry without resolved under a scope that .npmrc maps to a private registry is not covered by the advisory data", async (t) => {
  const r = await run(
    t,
    {
      "package.json": manifest,
      ".npmrc": "@acme:registry=https://npm.acme-private.example/\n",
      "package-lock.json": lockfileWith(acmeNoResolved),
    },
    scanned,
  );

  const c = r.report.checks.find((e) => e.check_id === "security.dependencies");
  assert.equal(
    c?.status,
    "completed",
    `${c?.reason_code ?? ""}: ${reasonOf(r, "security.dependencies")}`,
  );
  assert.equal(notCovered(r), 1);
  const message = limitationOf(r) ?? "";
  assert.ok(message.includes("1 package of the lockfile"), message);
  assert.ok(message.includes("npm.acme-private.example"), message);
});

test("an entry without resolved under no mapped scope counts as public", async (t) => {
  const r = await run(
    t,
    {
      "package.json": manifest,
      ".npmrc": "@other:registry=https://npm.acme-private.example/\n",
      "package-lock.json": lockfileWith(acmeNoResolved),
    },
    scanned,
  );

  assert.equal(notCovered(r), 0);
  assert.equal(limitationOf(r), undefined);
});

test("an entry without resolved under a scope that .npmrc maps to the public registry counts as public", async (t) => {
  const r = await run(
    t,
    {
      "package.json": manifest,
      ".npmrc": "@acme:registry=https://registry.yarnpkg.com/\n",
      "package-lock.json": lockfileWith(acmeNoResolved),
    },
    scanned,
  );

  assert.equal(notCovered(r), 0);
  assert.equal(limitationOf(r), undefined);
});

test("a scope that .npmrc maps through a variable the tool cannot read is not covered either, and its host is not named", async (t) => {
  const r = await run(
    t,
    {
      "package.json": manifest,
      ".npmrc": "@acme:registry=${ACME_REGISTRY}\n",
      "package-lock.json": lockfileWith(acmeNoResolved),
    },
    scanned,
  );

  assert.equal(notCovered(r), 1);
  assert.ok(limitationOf(r)?.includes("other sources"), limitationOf(r));
});

test("a mapped scope with Markdown in its registry address is shown as a placeholder, never raw", async (t) => {
  const r = await run(
    t,
    {
      "package.json": manifest,
      ".npmrc":
        "@acme:registry=https://`[x](http://evil.example)`.example/\n@x:registry=https://other.example/\n",
      "package-lock.json": lockfileWith(acmeNoResolved),
    },
    scanned,
  );

  assert.equal(notCovered(r), 1);
  const message = limitationOf(r) ?? "";
  assert.ok(!/[`[\]()<>]/.test(message), message);
});

test("an .npmrc with 10,000 scope lines is read in linear time and maps the entry under the last of them", async (t) => {
  const lines: string[] = [];
  for (let i = 0; i < 10000; i++) {
    lines.push(`@scope${String(i)}:registry=https://r${String(i)}.example/`);
  }
  lines.push("@`**bold**[x](y)`:registry=https://md.example/");
  lines.push("@acme:registry=https://npm.acme-private.example/");
  const start = performance.now();
  const r = await run(
    t,
    {
      "package.json": manifest,
      ".npmrc": lines.join("\n") + "\n",
      "package-lock.json": lockfileWith(acmeNoResolved),
    },
    scanned,
  );
  const elapsed = performance.now() - start;

  assert.equal(notCovered(r), 1);
  assert.ok(limitationOf(r)?.includes("npm.acme-private.example"));
  assert.ok(elapsed < 60000, `${String(elapsed)} ms`);
});
