import assert from "node:assert/strict";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: security.dependencies never asks the
// advisory data about a local package, and a scan that saw every package
// npm downloaded is complete (spec 19, finding X2). The project
// local-file-dependency has two local `file:` dependencies, `shared-lib` and
// `dev-tool`, next to the registry package `is-odd` and its dependency
// `is-number`.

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

const registryPackages: [string, string][] = [
  ["is-number", "6.0.0"],
  ["is-odd", "3.0.1"],
];

async function run(
  t: Parameters<typeof copyProject>[0],
  scanned: [string, string][],
): Promise<StandInRun> {
  const original = copyProject(t, "local-file-dependency");
  return standInRun(t, ["test", original, "--only", "security.dependencies"], {
    containers: [
      {
        match: { image: "osv-scanner", cmd: "--format json" },
        stdout: osvReport(scanned),
      },
    ],
  });
}

test("a scan that saw the registry packages of a project with local packages is complete", async (t) => {
  const r = await run(t, registryPackages);

  const c = r.report.checks.find((e) => e.check_id === "security.dependencies");
  assert.equal(
    c?.status,
    "completed",
    `${c?.reason_code ?? ""}: ${reasonOf(r, "security.dependencies")}`,
  );
  assert.deepEqual(
    r.report.limitations.filter(
      (l) => l.reason_code === "scanner_package_mismatch",
    ),
    [],
  );
});

test("the lockfile the scanner reads holds no local package, so the advisory data is never asked about one", async (t) => {
  const r = await run(t, registryPackages);

  const copies = r.docker.copiedIn("osv-", "/scan/package-lock.json");
  assert.equal(copies.size, 1);
  const lock = JSON.parse([...copies.values()][0] ?? "") as {
    packages: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(lock.packages).sort(), [
    "",
    "node_modules/dev-tool",
    "node_modules/is-number",
    "node_modules/is-odd",
    "node_modules/shared-lib",
  ]);
});

test("a scan that reports a package of a local folder is still a mismatch, never read as fine", async (t) => {
  const r = await run(t, [...registryPackages, ["shared-lib", "1.0.0"]]);

  const c = r.report.checks.find((e) => e.check_id === "security.dependencies");
  assert.equal(c?.status, "partial");
  assert.equal(c.reason_code, "scanner_package_mismatch");
  assert.equal(
    reasonOf(r, "security.dependencies"),
    "osv-scanner reports 1 packages the lockfile does not list, so the two readers of the lockfile disagree: shared-lib@1.0.0",
  );
});
