import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { main } from "./cli.ts";
import { copyProject, LineHook } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker and a table of limits: the time limits of a
// Check execution, which are minutes in production, are milliseconds here.
// Every test has its own test timeout, so that a limit that does not apply
// fails the test instead of waiting for the production limit.
//
// A hanging container waits for the limit, so the limits below are generous
// next to the stand-in's answers (a few milliseconds each, a few seconds on a
// machine that is busy with a lot else): a test that runs
// next to thousands of others on a loaded machine still passes.

const testTimeout = 120_000;
const limitMs = 10_000;

// executionOf is the execution of a Check in the Report.
function executionOf(r: StandInRun, checkID: string) {
  return r.report.checks.find((c) => c.check_id === checkID);
}

// verbsOf is what the Run did with one container, from the record: when it
// started it and when it removed it, each call cut down to its first words.
function verbsOf(r: StandInRun, name: RegExp): string[] {
  const names = r.docker.created().containers.filter((n) => name.test(n));
  assert.equal(names.length, 1, `containers named ${String(name)}`);
  return r.docker
    .lines()
    .filter((l) => l.includes(names[0] ?? ""))
    .filter((l) => l.startsWith("start ") || l.startsWith("rm "))
    .map((l) => l.split(" ").slice(0, 2).join(" "));
}

// What the Run does with a container that hangs when it ends: it started it
// and removed it by force, which ends the process.
const startedAndRemoved = ["start --attach", "rm --force"];

test(
  "a container that hangs past the limit of a Check ends that Check timed_out, the others complete and the Run removes the container",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");

    const r = await standInRun(
      t,
      ["test", original],
      { containers: [{ match: { cmd: "/jspf/syntax-parse.js" }, hang: true }] },
      { limits: { checkMs: limitMs } },
    );

    const parse = executionOf(r, "syntax.parse");
    assert.equal(parse?.status, "timed_out");
    assert.equal(parse.reason_code, "timeout");
    assert.match(r.stderr, /finished syntax\.parse in .*: timed_out/);
    assert.deepEqual(
      r.report.checks
        .filter((c) => c.selected && c.applicability === "applicable")
        .filter((c) => c.status !== "completed")
        .map((c) => c.check_id),
      ["syntax.parse"],
    );
    assert.deepEqual(verbsOf(r, /-syntax-/), startedAndRemoved);
    r.docker.assertNothingLeft();
    // A Check that did not complete, and no Gate: exit 2 (README: Exit codes).
    assert.equal(r.code, 2);
    assert.equal(r.report.run.exit_code, 2);
    assert.equal(r.report.run.status, "incomplete");
    assert.deepEqual(check(r.reportDir), []);
  },
);

// clean-mocha has a package-lock.json and a Mocha suite. The stand-in answers
// the manifest of the installed Mocha, so that the Run reaches the suite.
const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

test(
  "an install that hangs past its own limit ends package.install timed_out, and the Check that needs it is blocked",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(
      t,
      ["test", original, "--only", "package.install,tests.existing"],
      {
        containers: [installedMocha, { match: { cmd: "npm ci" }, hang: true }],
      },
      // The other limits stay at their defaults: only the install's own applies.
      { limits: { installMs: limitMs } },
    );

    const install = executionOf(r, "package.install");
    assert.equal(install?.status, "timed_out");
    assert.equal(install.reason_code, "timeout");
    assert.match(r.stderr, /finished package\.install in .*: timed_out/);
    assert.equal(executionOf(r, "tests.existing")?.status, "blocked");
    assert.deepEqual(verbsOf(r, /-install-/), startedAndRemoved);
    r.docker.assertNothingLeft();
    assert.equal(r.code, 2);
    assert.deepEqual(check(r.reportDir), []);
  },
);

test(
  "a Suite run that hangs past its own limit ends tests.existing timed_out, and the install before it completed",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(
      t,
      ["test", original, "--only", "package.install,tests.existing"],
      {
        containers: [
          installedMocha,
          { match: { cmd: "mocha.js --reporter" }, hang: true },
        ],
      },
      { limits: { suiteRunMs: limitMs } },
    );

    assert.equal(executionOf(r, "package.install")?.status, "completed");
    const suite = executionOf(r, "tests.existing");
    assert.equal(suite?.status, "timed_out");
    assert.equal(suite.reason_code, "timeout");
    assert.match(r.stderr, /finished tests\.existing in .*: timed_out/);
    assert.deepEqual(verbsOf(r, /-tests-/), startedAndRemoved);
    r.docker.assertNothingLeft();
    assert.equal(r.code, 2);
    assert.deepEqual(check(r.reportDir), []);
  },
);

// The smallest Budget is the reserve plus the work time, both from the table.
// The Budget tests below shorten them through it instead of passing a Budget
// of a few seconds that a real Run would refuse.
const minute = 60_000;

test(
  "a Budget with one millisecond of work left beyond the reserve starts no Check execution, every selected Check is budget_exhausted and the Report says so",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");

    const r = await standInRun(
      t,
      // The reserve takes the whole Budget but one millisecond.
      ["test", original, "--budget", "300001ms"],
      {},
      { limits: { reserveMs: 5 * minute, minimumWorkMs: 1 } },
    );

    assert.equal(r.code, 2, r.stderr);
    const selected = r.report.checks.filter(
      (c) => c.selected && c.applicability === "applicable",
    );
    assert.ok(selected.length > 10);
    assert.deepEqual(
      selected.filter((c) => c.status !== "budget_exhausted"),
      [],
    );
    assert.deepEqual(
      selected.filter((c) => c.reason_code !== "budget_exhausted"),
      [],
    );
    assert.equal(r.report.run.status, "incomplete");
    assert.equal(r.report.run.budget_seconds, 300);
    // No Check execution started: no container ran at all.
    assert.deepEqual(
      r.docker.lines().filter((l) => l.startsWith("start ")),
      [],
    );
    assert.doesNotMatch(r.stderr, /^.*running /m);
    const md = readFileSync(join(r.reportDir, "report.md"), "utf8");
    assert.match(md, /budget_exhausted/);
    r.docker.assertNothingLeft();
    assert.deepEqual(check(r.reportDir), []);
  },
);

test(
  "the Budget that a CI_JOB_TIMEOUT counted from the start of the job leaves is the Budget of the Report",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const startedAt = new Date(Date.now() - 3600_000)
      .toISOString()
      .replace(/\.\d+Z$/, "Z");

    const r = await standInRun(
      t,
      ["test", original],
      {},
      {
        env: { CI_JOB_TIMEOUT: "3930", CI_JOB_STARTED_AT: startedAt },
        // The reserve takes all of the Budget but a millisecond: no work.
        limits: { reserveMs: 20_000, minimumWorkMs: 1 },
      },
    );

    // 3930 s minus an hour and a little minus five minutes: about 29 s.
    assert.equal(r.report.run.budget_source, "ci_job_timeout", r.stderr);
    assert.ok(
      r.report.run.budget_seconds >= 20 && r.report.run.budget_seconds <= 30,
      String(r.report.run.budget_seconds),
    );
    r.docker.assertNothingLeft();
    assert.deepEqual(check(r.reportDir), []);
  },
);

test(
  "a Budget that ends mid-Run keeps the results of the Checks that finished, marks the rest budget_exhausted, leaves the reserve for the Report and cleans up",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const scenario = {
      daemon: { cpus: 2 },
      containers: [{ match: { cmd: "/jspf/syntax-parse.js" }, hang: true }],
    };

    // How long this machine, in this minute, takes to bring a Run to the
    // container that hangs: a first Run goes that far and is cancelled. The
    // Budget of the Run under test is a multiple of it, so that the Run
    // reaches the container however slow the machine is, and the time between
    // the end of the work and the end of the Budget is a multiple of it too.
    const began = Date.now();
    let toHangMs = 0;
    const first = new AbortController();
    await standInRun(t, ["test", original], scenario, {
      signal: first.signal,
      onStderrLine: (line) => {
        if (toHangMs === 0 && line.includes("running syntax.parse")) {
          toHangMs = Date.now() - began;
          first.abort();
        }
      },
    });
    assert.ok(toHangMs > 0, "the first Run never reached syntax.parse");
    const reserveMs = Math.max(3_000, 2 * toHangMs);
    const budgetMs = reserveMs + Math.max(13_000, 4 * toHangMs);

    // One worker and a container that never ends: the first Check that needs a
    // container holds the Run until the work ends, one reserve before the end
    // of the Budget.
    const r = await standInRun(
      t,
      ["test", original, "--budget", `${String(budgetMs)}ms`],
      scenario,
      { limits: { reserveMs, minimumWorkMs: 1_000 } },
    );

    const selected = r.report.checks.filter(
      (c) => c.selected && c.applicability === "applicable",
    );
    const done = selected.filter((c) => c.status === "completed");
    const ended = selected.filter((c) => c.status === "budget_exhausted");
    // Every Check either finished or carries budget_exhausted.
    assert.equal(done.length + ended.length, selected.length);
    // The Checks that finished before the work ended keep their results.
    const finished = [
      ...r.stderr.matchAll(/finished (\S+) in \S+: completed/g),
    ];
    assert.ok(finished.length >= 3, r.stderr);
    for (const [, id] of finished) {
      assert.equal(
        done.find((c) => c.check_id === id)?.status,
        "completed",
        id,
      );
    }
    // The one that held the Run ended with the Budget, not with a time limit,
    // and the Checks behind it never started.
    assert.equal(executionOf(r, "syntax.parse")?.status, "budget_exhausted");
    assert.equal(
      executionOf(r, "syntax.parse")?.reason_code,
      "budget_exhausted",
    );
    // The secret scan runs before every other Check (spec 21, ticket 09), so
    // it is not one of those behind the hung one: it finished first.
    assert.equal(executionOf(r, "security.secrets")?.status, "completed");
    const behind = ended.find((c) => c.check_id !== "syntax.parse");
    assert.ok(behind !== undefined, "no Check was left behind");
    assert.match(
      r.stderr,
      new RegExp(
        `not started ${behind.check_id.replace(".", "\\.")} in .*: budget_exhausted`,
      ),
    );
    assert.deepEqual(
      ended.filter((c) => c.reason_code !== "budget_exhausted"),
      [],
    );
    // The reserve was enough: the Report is complete, valid and written before
    // the Budget ended.
    assert.equal(r.code, 2);
    assert.equal(r.report.run.status, "incomplete");
    assert.ok(
      r.report.run.duration_ms < budgetMs,
      `the Run took ${String(r.report.run.duration_ms)} ms of its ${String(budgetMs)} ms`,
    );
    assert.deepEqual(check(r.reportDir), []);
    // The cleanup calls are in the record: the hung container was removed by
    // force, and so were the Run's network and volumes.
    assert.deepEqual(verbsOf(r, /-syntax-/), startedAndRemoved);
    const lines = r.docker.lines();
    assert.ok(lines.some((l) => l.startsWith("network rm ")));
    assert.ok(lines.some((l) => l.startsWith("volume rm ")));
    r.docker.assertNothingLeft();
  },
);

test("a bad table of limits makes main return a rejected Promise, never throw, and write nothing", async () => {
  for (const [args, table, message] of [
    [["test", "."], { checkMs: 0.5 }, /checkMs must be a positive whole/],
    [["benchmark", "."], { checkMs: -1 }, /checkMs must be a positive whole/],
    [["list-checks"], { toString: 5 }, /unknown limit toString/],
    [["help"], { checkTimeout: 5 }, /unknown limit checkTimeout/],
  ] as const) {
    const out = new LineHook();
    const err = new LineHook();
    let promise: Promise<number> = Promise.resolve(0);
    assert.doesNotThrow(() => {
      promise = main(
        args,
        () => "",
        out,
        err,
        new AbortController().signal,
        undefined,
        table as never,
      );
    }, args.join(" "));
    await assert.rejects(promise, message);
    assert.equal(out.text + err.text, "", "nothing was written");
  }
});
