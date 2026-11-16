import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import {
  LabelCache,
  LabelDeadline,
  LabelHost,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
  LabelToolsetVersion,
} from "../docker/driver.ts";
import { ownProcessStart, processNamespace } from "../docker/procid.ts";
import {
  type StandInDocker,
  standInDocker,
} from "../testkit/docker.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { formatRFC3339 } from "../gocompat/time.ts";

// Seam A with the stand-in docker: the Docker setup check, the sweep and the
// removal of old toolset volumes have time limits, and the Budget counts
// everything from the start of the process. The limits are shortened through
// the table of limits. The stand-in answers in milliseconds, so the shortened
// limits are generous next to it, and every test has its own test timeout so
// that a limit that does not apply fails the test instead of waiting.

const testTimeout = 30_000;
const limitMs = 1_500;

// A Run of a project with a syntax check and nothing else that needs more
// than the node image and the toolset: the toolset volume is needed by
// syntax.parse, so a test that hangs the removal of old toolset volumes
// picks Checks that do not mount it.
const args = (t: Parameters<typeof copyProject>[0]): string[] => [
  "test",
  copyProject(t, "typed-js-handlers"),
  "--only",
  "syntax.parse",
];

// warnings are the progress lines of stderr that are a warning about the
// thing, without their time.
function warnings(stderr: string, about: RegExp): string[] {
  return stderr
    .split("\n")
    .map((l) => l.replace(/^\S+Z /, ""))
    .filter((l) => l.startsWith("warning:") && about.test(l));
}

// assertWarnedIffNoCheckRan: the warning that the Budget ended during
// Preparation is on stderr exactly when no Check started. A test that cannot
// say how far a loaded machine gets before its Budget ends still states this.
function assertWarnedIffNoCheckRan(stderr: string): void {
  assert.equal(
    stderr.includes("no Check ran"),
    !/^\S+Z running /m.test(stderr),
    stderr,
  );
}

// deadPid is the process ID of a process that has ended.
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(child.pid > 0);
  return child.pid;
}

describe("time limits of the Preparation phase", { concurrency: 4 }, () => {
  test(
    "a Docker daemon that never answers the first call of the setup check ends the Run with exit 3 and the limit, and leaves no report folder",
    { timeout: testTimeout },
    async (t) => {
      const out = join(tempDir(t), "attempt-1");

      const r = await standInRun(
        t,
        [...args(t), "--output-dir", out],
        { calls: [{ match: "info *", hang: true }] },
        { limits: { preflightCallMs: limitMs } },
      );

      assert.equal(r.code, 3, r.stderr);
      assert.match(
        r.stderr,
        /js-prueffactory: the Docker daemon did not answer within 1\.5s\n$/,
      );
      assert.doesNotMatch(r.stderr, /not reachable|cannot run docker/);
      assert.equal(r.stdout, "");
      assert.equal(existsSync(out), false, "the report folder is left");
      assert.deepEqual(readdirSync(r.tmp), []);
    },
  );

  test(
    "each docker call of the setup check has its own limit: a second call that hangs ends the Run the same way",
    { timeout: testTimeout },
    async (t) => {
      const r = await standInRun(
        t,
        args(t),
        { calls: [{ match: "version *", hang: true }] },
        { limits: { preflightCallMs: limitMs } },
      );

      assert.equal(r.code, 3, r.stderr);
      assert.match(
        r.stderr,
        /js-prueffactory: the Docker daemon did not answer within 1\.5s\n$/,
      );
      assert.equal(r.stdout, "");
    },
  );

  test(
    "a Docker daemon that answers the setup check slowly but within its limit does not end the Run",
    { timeout: testTimeout },
    async (t) => {
      const r = await standInRun(
        t,
        args(t),
        { calls: [{ match: "info *", slow: true, delayMs: 300 }] },
        { limits: { preflightCallMs: 20_000 } },
      );

      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /did not answer/);
    },
  );

  test(
    "a sweep that hangs on the removal of a leftover warns once after its limit, goes on and completes the Run",
    { timeout: testTimeout },
    async (t) => {
      const name = "jspf-20250101T000000Z-leftover-container";
      const docker = standInDocker(t, {
        calls: [{ match: `rm --force --volumes ${name}`, hang: true }],
      });
      plantDeadContainer(docker, name);

      const r = await standInRun(
        t,
        args(t),
        {},
        { docker, limits: { sweepMs: limitMs } },
      );

      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(
        warnings(r.stderr, /sweep/),
        [
          "warning: the sweep of leftovers of dead Runs did not finish within 1.5s; going on",
        ],
        r.stderr,
      );
      assert.equal(r.report.run.exit_code, 0);
      assert.deepEqual(check(r.reportDir), []);
      docker.assertCovered();
    },
  );

  test(
    "a sweep that hangs on its first listing warns once and the Run completes",
    { timeout: testTimeout },
    async (t) => {
      const r = await standInRun(
        t,
        args(t),
        {
          calls: [
            {
              match:
                "ps --all --filter label=js-prueffactory.run-id --format *",
              hang: true,
            },
          ],
        },
        { limits: { sweepMs: limitMs } },
      );

      assert.equal(r.code, 0, r.stderr);
      assert.equal(warnings(r.stderr, /sweep/).length, 1, r.stderr);
      assert.deepEqual(check(r.reportDir), []);
    },
  );

  test(
    "the removal of old toolset volumes that hangs warns once after its limit, goes on and completes the Run",
    { timeout: testTimeout },
    async (t) => {
      const docker = standInDocker(t, {
        calls: [{ match: "volume rm *jspf-toolset-0.0.0-old", hang: true }],
      });
      docker.plant("volume", "jspf-toolset-0.0.0-old", {
        [LabelCache]: "toolset",
        [LabelToolsetVersion]: "0.0.0-old",
      });

      const r = await standInRun(
        t,
        // A Check that needs no toolset volume, so that the Run itself does not
        // try to remove the old volume again while it prepares.
        [
          "test",
          copyProject(t, "typed-js-handlers"),
          "--only",
          "security.secrets",
        ],
        {},
        { docker, limits: { oldToolsetCleanupMs: limitMs } },
      );

      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(
        warnings(r.stderr, /toolset volumes/),
        [
          "warning: the removal of toolset volumes of other versions did not finish within 1.5s; going on",
        ],
        r.stderr,
      );
      assert.deepEqual(check(r.reportDir), []);
    },
  );

  test(
    "a Budget that ends while the Docker setup check is slow: the Checks end budget_exhausted at the Budget counted from the start of the process",
    { timeout: 90_000 },
    async (t) => {
      const before = performance.now();

      // The Budget is 2m and the reserve 100s, so Checks end 20s after the start
      // of the process. The check of the daemon takes 14s. A clock that started
      // after it would end the Check at about 34s. The bound is generous so
      // that a loaded machine does not fail the test.
      const r = await standInRun(
        t,
        [...args(t), "--budget", "2m"],
        {
          calls: [{ match: "info *", slow: true, delayMs: 14_000 }],
          containers: [{ match: { cmd: "/jspf/syntax-parse.js" }, hang: true }],
        },
        { limits: { reserveMs: 100_000, minimumWorkMs: 1_000 } },
      );
      const elapsed = performance.now() - before;

      assert.equal(r.code, 2, r.stderr);
      const parse = r.report.checks.find((c) => c.check_id === "syntax.parse");
      assert.equal(parse?.status, "budget_exhausted");
      assert.equal(parse.reason_code, "budget_exhausted");
      assert.equal(r.report.run.budget_seconds, 120);
      assertWarnedIffNoCheckRan(r.stderr);
      assert.ok(elapsed < 32_000, `the Run took ${String(elapsed)} ms`);
      r.docker.assertNothingLeft();
      assert.deepEqual(check(r.reportDir), []);
    },
  );

  test(
    "a Budget that ends before the first Check starts warns on stderr, writes the Report with every Check budget_exhausted and exits 2",
    { timeout: testTimeout },
    async (t) => {
      // Checks must end 2s after the start of the process; the check of the
      // daemon takes 2.5s.
      const r = await standInRun(
        t,
        [...args(t), "--budget", "2m"],
        { calls: [{ match: "info *", slow: true, delayMs: 2_500 }] },
        { limits: { reserveMs: 118_000, minimumWorkMs: 1_000 } },
      );

      assert.equal(r.code, 2, r.stderr);
      assert.match(
        r.stderr,
        /Z warning: the Budget ended during Preparation; no Check ran$/m,
      );
      const selected = r.report.checks.filter(
        (c) => c.selected && c.applicability === "applicable",
      );
      assert.ok(selected.length > 0);
      assert.deepEqual(
        selected.filter((c) => c.reason_code !== "budget_exhausted"),
        [],
      );
      assert.equal(r.report.run.exit_code, 2);
      assertWarnedIffNoCheckRan(r.stderr);
      assert.deepEqual(check(r.reportDir), []);
    },
  );

  // plantDeadContainer makes a container of a dead Run exist in a stand-in
  // docker.
  function plantDeadContainer(docker: StandInDocker, name: string): void {
    const start = ownProcessStart();
    const namespace = processNamespace();
    docker.plant("container", name, {
      [LabelRunID]: "20250101T000000Z-leftover",
      [LabelHost]: hostname(),
      [LabelPID]: String(deadPid()),
      [LabelDeadline]: formatRFC3339(new Date(Date.now() - 3_600_000)),
      ...(start === undefined ? {} : { [LabelPIDStart]: start }),
      ...(namespace === undefined ? {} : { [LabelPIDNamespace]: namespace }),
    });
  }
});
