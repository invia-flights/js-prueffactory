// security.dependencies on a lockfile of many entries that each have an
// advisory (spec "Survive hostile input", ticket 12): interpreting the report
// and locating the Findings take a time that is linear in the advisories, and
// an interrupt or the end of the Budget stops the Check while it works. The
// bounds are generous multiples of what a quiet machine needs and far below
// the 20 s that 8,000 advisories took when each looked through the lockfile.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseLock } from "../lockfile/lockfile.ts";
import { StatusCompleted, type Finding } from "../resultset/types.ts";
import { Input } from "./input.ts";
import { impl, packageContext, tree } from "./checks.testutil.ts";
import { bigLockfile } from "./lockfile_scale.testutil.ts";
import { interpretOSV } from "./security_dependencies_osv.ts";
import { stubDocker } from "./unreadable_output.testutil.ts";
import type { TestContext } from "node:test";

/** osvReport is the report of osv-scanner for count package versions that each have one advisory. */
function osvReport(count: number): Buffer {
  const packages: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const name = `p${String(i)}`;
    const id = `GHSA-${String(i).padStart(4, "0")}`;
    packages.push({
      package: { name, version: "1.0.0", ecosystem: "npm" },
      groups: [{ ids: [id], aliases: [id], max_severity: "5.0" }],
      vulnerabilities: [
        {
          id,
          aliases: [],
          summary: "Something is wrong",
          affected: [
            {
              package: { name, ecosystem: "npm" },
              ranges: [
                {
                  type: "SEMVER",
                  events: [{ introduced: "0" }, { fixed: "1.0.1" }],
                },
              ],
            },
          ],
        },
      ],
    });
  }
  return Buffer.from(JSON.stringify({ results: [{ packages }] }));
}

test("8,000 advisories are interpreted in a time that is linear in them", () => {
  const lock = parseLock(Buffer.from(bigLockfile(8000)));
  const report = osvReport(8000);

  const start = performance.now();
  const got = interpretOSV(report, lock);
  const took = performance.now() - start;

  assert.equal(got.length, 8000);
  assert.deepEqual(
    [got[0]?.package, got[0]?.scope, got[0]?.fixed, got[0]?.lockKey],
    ["p0", "prod", "1.0.1", "node_modules/p0"],
  );
  // 20 s when each advisory looks through the lockfile; the ticket asks for
  // two seconds on a quiet machine.
  assert.ok(took < 6000, `took ${String(Math.round(took))} ms`);
});

const advisories = {
  advisoryVolume: "jspf-advisory",
  advisoryDate: new Date("2026-11-03T00:00:00Z"),
};

/** inputWith is the Input of the root package of a lockfile with count entries, with osv-scanner stood in. */
function inputWith(t: TestContext, count: number): Input {
  const proj = tree(t, {
    "package.json": '{"name":"big","version":"1.0.0"}',
    "package-lock.json": bigLockfile(count),
  });
  const report = osvReport(count);
  return new Input({
    project: proj,
    context: packageContext(proj, "."),
    originalPath: proj.root,
    snapshotDir: proj.root,
    docker: stubDocker(() => ({ exitCode: 1, stdout: report })),
    network: "jspf-run-net",
    ...advisories,
  });
}

test("the Check locates 8,000 advisories at their lines in a time that is linear in them", async (t) => {
  const input = inputWith(t, 8000);

  const start = performance.now();
  const res = await impl("security.dependencies").run(
    new AbortController().signal,
    input,
  );
  const took = performance.now() - start;

  assert.equal(res.status, StatusCompleted, res.reason);
  const findings: Finding[] = res.findings ?? [];
  assert.equal(findings.length, 8000);
  const lines = Buffer.from(bigLockfile(8000)).toString().split("\n");
  for (const f of [findings[0], findings[4000], findings[7999]]) {
    const key = /`([^`]*)`/.exec(f?.message ?? "")?.[1] ?? "";
    const at = f?.locations[0]?.start;
    assert.equal(lines[(at?.line ?? 0) - 1], `    "node_modules/${key}": {`);
  }
  assert.ok(took < 15_000, `took ${String(Math.round(took))} ms`);
});

test("security.dependencies ends within a second of a signal that is aborted already", async (t) => {
  const input = inputWith(t, 3000);
  const controller = new AbortController();
  controller.abort();

  const start = performance.now();
  await assert.rejects(
    impl("security.dependencies").run(controller.signal, input),
    /context canceled/,
  );

  assert.ok(performance.now() - start < 1000);
});

test("security.dependencies stops within a second of an interrupt that comes while it makes the Findings", async (t) => {
  const input = inputWith(t, 16_000);
  const controller = new AbortController();
  let abortedAt = 0;
  setTimeout(() => {
    abortedAt = performance.now();
    controller.abort();
  }, 20);

  await assert.rejects(
    impl("security.dependencies").run(controller.signal, input),
    /context canceled/,
  );

  assert.ok(abortedAt > 0, "the interrupt never came");
  assert.ok(performance.now() - abortedAt < 1000);
});
