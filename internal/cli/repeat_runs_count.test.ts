import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import type { Scenario } from "../testkit/docker.testutil.ts";
import {
  endLine,
  eventFileOf,
  failedResultLine,
  foundLine,
  resultLine,
  wholeRun,
} from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";
import { full, type Full, limitationOf } from "./suites.testutil.ts";

// Seam A with the stand-in docker (spec 17, ticket 07; findings T5, T13): a
// Repeat run counts only when its events ended and the agreement rule calls
// it completed. Any other Repeat run is left out of every comparison, and the
// Check says so with the reason code repeat_run_incomplete. The Mocha project
// announces every test before the first one runs, so a Repeat run that dies
// leaves the tests it did not reach without a result. The test container of
// run n is tests-c-0002-run<n>, and its event file is events-c-0002-run<n>.

const flaky = "tests.flaky";
const rejections = "runtime.unhandled-rejections";

const mochaManifest = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"name":"mocha","version":"10.8.2","bin":"./bin/mocha.js"}',
};

/** cutRun announces `announced` tests and gives a result to the first `done`. */
function cutRun(announced: number, done: number): Buffer {
  const lines: string[] = [];
  for (let i = 1; i <= announced; i++) {
    lines.push(foundLine(i));
  }
  for (let i = 1; i <= done; i++) {
    lines.push(resultLine(i));
  }
  return Buffer.from(lines.join(""));
}

/** cutRunWithAFailure is a run cut after a failing test: three passed, the fourth failed. */
function cutRunWithAFailure(): Buffer {
  const lines: string[] = [];
  for (let i = 1; i <= 10; i++) {
    lines.push(foundLine(i));
  }
  lines.push(resultLine(1), resultLine(2), resultLine(3), failedResultLine(4));
  return Buffer.from(lines.join(""));
}

/** failedAt is a finished run of `count` tests in which test number `bad` failed. */
function failedAt(count: number, bad: number): Buffer {
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) {
    lines.push(foundLine(i));
  }
  for (let i = 1; i <= count; i++) {
    lines.push(i === bad ? failedResultLine(i) : resultLine(i));
  }
  lines.push(endLine);
  return Buffer.from(lines.join(""));
}

function run(
  t: TestContext,
  only: string,
  scenario: Scenario,
  limits: Partial<Limits> = {},
): Promise<StandInRun> {
  const original = copyProject(t, "clean-mocha");
  return standInRun(t, ["test", original, "--only", only], scenario, {
    limits,
  });
}

function execution(s: Full, id: string): Full["checks"][number] {
  const e = s.checks.filter((c) => c.check_id === id && c.selected);
  assert.equal(e.length, 1, `one ${id} execution`);
  assert.ok(e[0] !== undefined);
  return e[0];
}

function rulesOf(s: Full, id: string): string[] {
  return s.findings
    .filter((f) => f.check_id === id)
    .map((f) => f.rule_id ?? "");
}

/** the first run passes ten tests */
const first = eventFileOf(wholeRun(10));

describe("Repeat runs that are left out", { concurrency: 4 }, () => {
  test("a Repeat run that ran out of memory after four of ten tests is left out: no flaky-test Finding, and tests.flaky is partial with repeat_run_incomplete naming the Suite, the run and the cause", async (t) => {
    const r = await run(t, flaky, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(cutRun(10, 4), 2),
        { match: { name: "tests-c-0002-run2" }, exit: 137, oomKilled: true },
        eventFileOf(wholeRun(10), 3),
      ],
    });

    const s = full(r);
    const e = execution(s, flaky);
    assert.deepEqual(rulesOf(s, flaky), [], r.stderr);
    assert.equal(e.status, "partial", r.stderr);
    assert.equal(e.reason_code, "repeat_run_incomplete");
    assert.match(
      reasonOf(r, flaky),
      /^Run 2 of the suite `scripts\.test` is left out: .*ran out of its \d+ MB of memory/,
    );
  });

  test("a Repeat run whose process died before the end event is left out, and the reason says that the process died", async (t) => {
    const r = await run(t, flaky, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(cutRun(10, 4), 3),
        { match: { name: "tests-c-0002-run3" }, exit: 7 },
        eventFileOf(wholeRun(10), 2),
      ],
    });

    const s = full(r);
    const e = execution(s, flaky);
    assert.deepEqual(rulesOf(s, flaky), [], r.stderr);
    assert.equal(e.status, "partial");
    assert.equal(e.reason_code, "repeat_run_incomplete");
    assert.match(
      reasonOf(r, flaky),
      /^Run 3 of the suite `scripts\.test` is left out: the test process died before the run ended \(exit code 7\)/,
    );
  });

  test("a Repeat run that ran into its time limit is left out, and the reason names the limit", async (t) => {
    const r = await run(
      t,
      flaky,
      {
        containers: [
          mochaManifest,
          first,
          eventFileOf(cutRunWithAFailure(), 2),
          { match: { name: "tests-c-0002-run2" }, hang: true },
          eventFileOf(wholeRun(10), 3),
        ],
      },
      { suiteRunMs: 3_000 },
    );

    const s = full(r);
    const e = execution(s, flaky);
    assert.deepEqual(rulesOf(s, flaky), [], r.stderr);
    assert.equal(e.status, "partial");
    assert.equal(e.reason_code, "repeat_run_incomplete");
    assert.match(
      reasonOf(r, flaky),
      /^Run 2 of the suite `scripts\.test` is left out: it ran into its time limit of 3s/,
    );
  });

  test("a Repeat run whose events ended without a failure while the process exited by itself with 1 is left out", async (t) => {
    const r = await run(t, flaky, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(wholeRun(10), 2),
        { match: { name: "tests-c-0002-run2" }, exit: 1 },
        eventFileOf(wholeRun(10), 3),
      ],
    });

    const s = full(r);
    const e = execution(s, flaky);
    assert.deepEqual(rulesOf(s, flaky), [], r.stderr);
    assert.equal(e.status, "partial");
    assert.equal(e.reason_code, "repeat_run_incomplete");
    assert.match(
      reasonOf(r, flaky),
      /^Run 2 of the suite `scripts\.test` is left out: the test process exited with code 1 after the run ended, but no failing test was recorded/,
    );
  });

  test("with one Repeat run left out, a test that passed in the first run and failed in the other Repeat run is still flaky", async (t) => {
    const r = await run(t, flaky, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(cutRun(10, 4), 2),
        { match: { name: "tests-c-0002-run2" }, exit: 137, oomKilled: true },
        eventFileOf(failedAt(10, 6), 3),
      ],
    });

    const s = full(r);
    const e = execution(s, flaky);
    assert.equal(e.status, "partial", r.stderr);
    assert.equal(e.reason_code, "repeat_run_incomplete");
    const fs = s.findings.filter((f) => f.check_id === flaky);
    assert.equal(fs.length, 1, JSON.stringify(fs.map((f) => f.title)));
    const f = fs[0];
    assert.ok(f !== undefined);
    assert.equal(f.rule_id, "flaky-test");
    assert.match(f.title, /test 6/);
    assert.match(f.title, /\(runs: passed, failed\)/);
  });

  test("with both Repeat runs left out there is no flaky Finding and the Check is partial", async (t) => {
    const r = await run(t, flaky, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(cutRun(10, 4), 2),
        { match: { name: "tests-c-0002-run2" }, exit: 137, oomKilled: true },
        eventFileOf(cutRun(10, 2), 3),
        { match: { name: "tests-c-0002-run3" }, exit: 3 },
      ],
    });

    const s = full(r);
    const e = execution(s, flaky);
    assert.deepEqual(rulesOf(s, flaky), [], r.stderr);
    assert.equal(e.status, "partial");
    assert.equal(e.reason_code, "repeat_run_incomplete");
    assert.match(reasonOf(r, flaky), /^Run 2 of the suite `scripts\.test`/);
  });

  test("a dead strict run gives no unhandled-rejection Finding, and runtime.unhandled-rejections is partial with the reason", async (t) => {
    // Without tests.flaky the strict run is run 2. The first run passes every
    // test; the strict run is killed after four of ten.
    const r = await run(t, rejections, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(cutRun(10, 4), 2),
        { match: { name: "tests-c-0002-run2" }, exit: 137, oomKilled: true },
      ],
    });

    const s = full(r);
    const e = execution(s, rejections);
    assert.deepEqual(rulesOf(s, rejections), [], r.stderr);
    assert.equal(e.status, "partial");
    assert.equal(e.reason_code, "repeat_run_incomplete");
    assert.match(
      reasonOf(r, rejections),
      /^Run 2 of the suite `scripts\.test` is left out: .*ran out of its \d+ MB of memory/,
    );
  });

  test("a strict run that ended with a recorded failure counts even though the process exited with 1", async (t) => {
    const r = await run(t, rejections, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(failedAt(10, 6), 2),
        { match: { name: "tests-c-0002-run2" }, exit: 1 },
      ],
    });

    const s = full(r);
    const e = execution(s, rejections);
    assert.equal(e.status, "completed", r.stderr);
    assert.deepEqual(rulesOf(s, rejections), ["unhandled-rejection"]);
    assert.equal(limitationOf(s, "test_results_incomplete"), undefined);
  });

  // The command of a run: no run has a c8 wrapper (ticket 09), so every Repeat
  // run has the runner's own command, as the first run has it, and none of them
  // writes into the volume of the raw coverage; every run has the Node switch.

  function suiteCreates(r: StandInRun): Map<string, string> {
    const out = new Map<string, string>();
    for (const l of r.docker.lines()) {
      const m = /^create --name jspf-\S+?-tests-c-0002(-run\d)? /.exec(l);
      if (m !== null) {
        out.set(m[1]?.slice(1) ?? "run1", l);
      }
    }
    return out;
  }

  /** afterTheImage is the command of the container: everything after the image reference. */
  function afterTheImage(create: string): string {
    const i = create.indexOf(" node@sha256:");
    assert.notEqual(i, -1, create);
    return create.slice(i + 1).replace(/^\S+ /, "");
  }

  /** coverageEnvOf is the NODE_V8_COVERAGE setting of a create line, "" when it has none. */
  function coverageEnvOf(create: string): string {
    const m = /(?:^| )(NODE_V8_COVERAGE=\S+)/.exec(create);
    return m?.[1] ?? "";
  }

  test("the Repeat runs of tests.flaky have the first run's command, no c8 around it and no coverage volume, and one coverage report is built", async (t) => {
    const r = await run(t, "tests.flaky,tests.coverage", {
      containers: [
        mochaManifest,
        first,
        eventFileOf(wholeRun(10), 2),
        eventFileOf(wholeRun(10), 3),
      ],
    });

    const creates = suiteCreates(r);
    assert.deepEqual([...creates.keys()], ["run1", "run2", "run3"], r.stderr);
    const firstCmd = afterTheImage(creates.get("run1") ?? "");
    assert.ok(!firstCmd.includes("c8.js"), firstCmd);
    assert.ok(
      (creates.get("run1") ?? "").includes(":/jspf-cov"),
      "the first run writes its raw coverage into the volume",
    );
    // The same switch of Node on every run, so that a test that fails only
    // when V8 collects coverage is not called flaky (spec 17, decision 5): the
    // first run writes into the volume, the Repeat runs into a folder of their
    // own that nobody reads.
    const firstEnv = coverageEnvOf(creates.get("run1") ?? "");
    assert.equal(firstEnv, "NODE_V8_COVERAGE=/jspf-cov/tmp");
    for (const run of ["run2", "run3"]) {
      const create = creates.get(run) ?? "";
      assert.equal(
        coverageEnvOf(create).split("=")[0],
        firstEnv.split("=")[0],
        `${run} has the same switch of Node as the first run`,
      );
      assert.equal(afterTheImage(create), firstCmd, `the command of ${run}`);
      assert.ok(
        !create.includes(":/jspf-cov"),
        `${run} must not write into the volume of the raw coverage`,
      );
    }
    const reports = r.docker
      .lines()
      .filter((l) => /^create --name \S+-coveragereport-/.test(l));
    assert.equal(reports.length, 1, "one coverage report, for the first run");
    assert.equal(
      full(r).checks.find((c) => c.check_id === flaky)?.status,
      "completed",
    );
  });

  test("without tests.coverage the Repeat runs have the first run's command too", async (t) => {
    const r = await run(t, flaky, {
      containers: [
        mochaManifest,
        first,
        eventFileOf(wholeRun(10), 2),
        eventFileOf(wholeRun(10), 3),
      ],
    });

    const creates = suiteCreates(r);
    const firstCmd = afterTheImage(creates.get("run1") ?? "");
    assert.ok(!firstCmd.includes("c8.js"), firstCmd);
    assert.equal(afterTheImage(creates.get("run2") ?? ""), firstCmd);
    assert.equal(afterTheImage(creates.get("run3") ?? ""), firstCmd);
  });

  test("the strict run of runtime.unhandled-rejections has its own flag and no c8, and its Finding says so", async (t) => {
    const r = await run(t, "runtime.unhandled-rejections,tests.coverage", {
      containers: [mochaManifest, first, eventFileOf(failedAt(10, 6), 2)],
    });

    const s = full(r);
    const f = s.findings.find((x) => x.rule_id === "unhandled-rejection");
    assert.ok(f !== undefined, r.stderr);
    assert.match(f.message, /with that flag of its own: it has no c8 wrapper/);
    const strict = suiteCreates(r).get("run2") ?? "";
    assert.ok(strict.includes("--unhandled-rejections=strict"), strict);
    assert.ok(!afterTheImage(strict).includes("c8.js"), strict);
    assert.equal(coverageEnvOf(strict).split("=")[0], "NODE_V8_COVERAGE");
  });
});
