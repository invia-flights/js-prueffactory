import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: what security.dependencies makes of a
// lockfile it cannot use and of an answer of osv-scanner that does not fit
// the lockfile.

function checkOf(
  r: StandInRun,
  id: string,
): StandInRun["report"]["checks"][number] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

// lockedPackages are the name and version of every package that the
// lockfile of a testdata project lists, read from the file itself.
function lockedPackages(original: string): { name: string; version: string }[] {
  const lock = JSON.parse(
    readFileSync(join(original, "package-lock.json"), "utf8"),
  ) as { packages: Record<string, { version?: string }> };
  const out: { name: string; version: string }[] = [];
  for (const [key, e] of Object.entries(lock.packages)) {
    if (key === "" || e.version === undefined) continue;
    out.push({
      name: key.slice(
        key.lastIndexOf("node_modules/") + "node_modules/".length,
      ),
      version: e.version,
    });
  }
  return out;
}

// osvReport is the JSON osv-scanner prints for a scan with --all-packages
// that saw exactly these packages and found no advisory.
function osvReport(packages: { name: string; version: string }[]): string {
  return JSON.stringify({
    results: [
      {
        source: { path: "/scan/package-lock.json", type: "lockfile" },
        packages: packages.map((p) => ({
          package: { ...p, ecosystem: "npm" },
        })),
      },
    ],
  });
}

const osvScan = { image: "osv-scanner", cmd: "--format json" };

test("a lockfile that npm install produced and that cannot be read makes security.dependencies unsupported with lockfile_unreadable", async (t) => {
  const original = copyProject(t, "no-lockfile");

  const r = await standInRun(
    t,
    ["test", original, "--only", "security.dependencies"],
    {
      containers: [
        // The install ran, and the file it left behind is not JSON.
        {
          match: { name: "lockfile-c-0002" },
          stdout: "this is not a lockfile\n",
        },
      ],
    },
  );

  const c = checkOf(r, "security.dependencies");
  assert.equal(c.status, "unsupported", r.stderr);
  assert.equal(c.reason_code, "lockfile_unreadable");
  assert.match(
    reasonOf(r, "security.dependencies"),
    /^the lockfile that npm install produced cannot be used: /,
  );
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "security.dependencies"),
    [],
  );
});

test("an osv-scanner answer with a package the lockfile does not hold makes security.dependencies partial with scanner_package_mismatch", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const seen = [
    ...lockedPackages(original),
    { name: "ghost", version: "9.9.9" },
  ];

  const r = await standInRun(
    t,
    ["test", original, "--only", "security.dependencies"],
    { containers: [{ match: osvScan, stdout: osvReport(seen) }] },
  );

  const c = checkOf(r, "security.dependencies");
  assert.equal(c.status, "partial", r.stderr);
  assert.equal(c.reason_code, "scanner_package_mismatch");
  assert.equal(
    reasonOf(r, "security.dependencies"),
    "osv-scanner reports 1 packages the lockfile does not list, so the two readers of the lockfile disagree: ghost@9.9.9",
  );
  const l = r.report.limitations.filter(
    (x) => x.reason_code === "scanner_package_mismatch",
  );
  assert.equal(l.length, 1, JSON.stringify(r.report.limitations));
  assert.equal(l[0]?.path, "package-lock.json");
});

test("an osv-scanner answer that leaves out a package of the lockfile makes security.dependencies partial: what it did not see is not clean", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const locked = lockedPackages(original);
  assert.ok(locked.length > 1);

  const r = await standInRun(
    t,
    ["test", original, "--only", "security.dependencies"],
    {
      containers: [{ match: osvScan, stdout: osvReport(locked.slice(1)) }],
    },
  );

  const c = checkOf(r, "security.dependencies");
  assert.equal(c.status, "partial", r.stderr);
  assert.equal(c.reason_code, "scanner_package_mismatch");
  const first = locked[0];
  assert.ok(first);
  assert.match(
    reasonOf(r, "security.dependencies"),
    new RegExp(
      `^osv-scanner did not see 1 of the ${String(locked.length)} packages the lockfile lists, so they were not checked for advisories: `,
    ),
  );
  assert.ok(
    reasonOf(r, "security.dependencies").includes(
      `${first.name}@${first.version}`,
    ),
  );
});
