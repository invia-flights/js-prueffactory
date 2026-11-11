import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { tempDir } from "./cli.testutil.ts";
import {
  assertHardStopSweep,
  hardStoppedRun,
  interruptedRun,
} from "./interrupts.testutil.ts";
import { copyProject, treeFingerprint } from "./realrun.testutil.ts";
import { assertCleanedUp, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: what the first and the second interrupt do
// to a whole Run, with a container of the scenario that hangs when the
// interrupt comes. The README says: the first Ctrl-C or SIGTERM removes the
// Run's containers, networks and volumes, writes a Report marked `cancelled`
// and exits with 130; a second Ctrl-C skips the Report and cleans up at once.
//
// The interrupt comes when the record shows that the Run started the container
// that hangs, so it always arrives while that container runs. Every test has
// its own test timeout: a Run that does not end on an interrupt fails the test
// instead of waiting for it.

const testTimeout = 120_000;

// executionOf is the execution of a Check in the Report.
function executionOf(r: StandInRun, checkID: string) {
  return r.report.checks.find((c) => c.check_id === checkID);
}

// reasonOf is the reason text of a Check's execution in the Report.
function reasonOf(r: StandInRun, checkID: string): string {
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { checks: { check_id: string; reason: string | null }[] };
  return doc.checks.find((c) => c.check_id === checkID)?.reason ?? "";
}

// assertCancelled is what every first interrupt leaves: exit 130, a Report
// with the status `cancelled` that passes the report check tool, every Check
// that was running or had not started `cancelled` with the reason code
// `cancelled`, and a Run that left nothing behind.
function assertCancelled(
  r: StandInRun,
  running: string[],
  neverStarted: string[],
): void {
  assert.equal(r.code, 130, r.stderr);
  assert.equal(r.report.run.status, "cancelled");
  assert.equal(r.report.run.exit_code, 130);
  assert.ok(existsSync(join(r.reportDir, "report.md")));
  assert.deepEqual(check(r.reportDir), []);
  for (const id of running) {
    const c = executionOf(r, id);
    assert.equal(c?.status, "cancelled", id);
    assert.equal(c.reason_code, "cancelled", id);
    assert.equal(reasonOf(r, id), "the Run was cancelled", id);
    assert.match(r.stderr, new RegExp(`finished ${id} in .*: cancelled`), id);
  }
  for (const id of neverStarted) {
    const c = executionOf(r, id);
    assert.equal(c?.status, "cancelled", id);
    assert.equal(c.reason_code, "cancelled", id);
    assert.equal(c.outcome, "unknown", id);
    assert.equal(
      reasonOf(r, id),
      "the Run was cancelled before this Check started",
      id,
    );
    assert.match(
      r.stderr,
      new RegExp(`not started ${id} in .*: cancelled`),
      id,
    );
  }
  assertCleanedUp(r);
}

test(
  "the first interrupt while a container hangs: exit 130, a cancelled Report, the Check that ran and the Checks that never started are cancelled, and the container is removed",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const before = treeFingerprint(original);

    // Two CPUs make one worker: the Check that hangs holds it, so the others
    // wait in the queue and never start.
    const r = await interruptedRun(
      t,
      ["test", original, "--only", "syntax.parse,lint.correctness,deps.tree"],
      {
        daemon: { cpus: 2 },
        containers: [{ match: { cmd: "/jspf/syntax-parse.js" }, hang: true }],
      },
      /-syntax-/,
    );

    assertCancelled(r, ["syntax.parse"], ["lint.correctness", "deps.tree"]);
    // The container that hung was removed by force, which ends its process.
    const hung = r.docker
      .created()
      .containers.find((c) => c.includes("-syntax-"));
    assert.ok(hung !== undefined);
    assert.ok(
      r.docker
        .lines()
        .some((l) => l.startsWith("rm --force") && l.endsWith(hung)),
    );
    // The Report says why in words, and the Original is as it was.
    assert.ok(r.report.source.original_unchanged);
    assert.equal(treeFingerprint(original), before, "the Original changed");
    assert.ok(r.reportDir !== "", "no Report folder was printed");
  },
);

// clean-mocha has a package-lock.json and a Mocha suite. The stand-in answers
// the manifest of the installed Mocha, so that the Run reaches the suite.
const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

test(
  "the first interrupt during the install step cancels package.install, the Check that needs it never starts and the install container is removed",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await interruptedRun(
      t,
      ["test", original, "--only", "package.install,tests.existing"],
      {
        containers: [installedMocha, { match: { cmd: "npm ci" }, hang: true }],
      },
      /-install-/,
    );

    assertCancelled(r, ["package.install"], ["tests.existing"]);
    assert.ok(
      r.docker.created().containers.some((c) => c.includes("-install-")),
      "the install container was never made",
    );
  },
);

test(
  "the first interrupt during a Suite run with a Service cancels tests.existing and removes the Service's container and network",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "node-test-service");

    const r = await interruptedRun(
      t,
      ["test", original, "--only", "package.install,tests.existing"],
      { containers: [{ match: { name: "tests-c-0002" }, hang: true }] },
      /-tests-c-0002$/,
    );

    assertCancelled(r, ["tests.existing"], []);
    assert.equal(executionOf(r, "package.install")?.status, "completed");
    // The Service was up when the interrupt came: it was started, and its own
    // network was made for it. Both are removed.
    const made = r.docker.created();
    const service = made.containers.filter((c) =>
      c.endsWith("-svc-c-0002-redis"),
    );
    const network = made.networks.filter((n) => n.endsWith("-svc-c-0002"));
    assert.equal(service.length, 1, "no Service container was made");
    assert.equal(network.length, 1, "no Service network was made");
    assert.ok(
      r.docker
        .lines()
        .some((l) => l.startsWith("start ") && l.endsWith(service[0] ?? "")),
      "the Service was never started",
    );
    assert.deepEqual(r.docker.removed().containers, made.containers);
    assert.deepEqual(r.docker.removed().networks, made.networks);
    assert.deepEqual(r.docker.left().containers, []);
    assert.deepEqual(r.docker.left().networks, []);
  },
);

test(
  "a second interrupt while the first is being handled ends the Run by the hard stop: exit 130, interrupted on stderr, no Report file, a second cleanup",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const out = join(tempDir(t), "report");

    const h = await hardStoppedRun(
      t,
      [
        "test",
        original,
        "--only",
        "syntax.parse,lint.correctness",
        "--output-dir",
        out,
      ],
      {
        daemon: { cpus: 2 },
        containers: [{ match: { cmd: "/jspf/syntax-parse.js" }, hang: true }],
      },
      /-syntax-/,
    );

    const r = h.r;
    assert.equal(r.code, 130, r.stderr);
    assert.equal(r.stdout, "", "a Report folder was printed");
    assert.match(
      r.stderr,
      /second interrupt: skipping the Report and cleaning up\n/,
    );
    assert.ok(r.stderr.endsWith("js-prueffactory: interrupted\n"), r.stderr);
    // No Report of any kind: not even a half-written one.
    assert.deepEqual(existsSync(out) ? readdirSync(out) : [], []);
    // The hard stop cleans up on its own account.
    assertHardStopSweep(h);
    assertCleanedUp(r);
  },
);
