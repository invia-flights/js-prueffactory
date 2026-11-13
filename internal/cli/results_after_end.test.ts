// Seam A with the stand-in docker: what the Run still does with a Suite after
// an interrupt or the end of the Budget (spec 17, ticket 08, finding T13). It
// reads the events the reporter wrote within a short limit, it does not start
// the coverage report, and the Report holds the test results that were read.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { defaultLimits } from "../limits/limits.ts";
import { standInDocker } from "../testkit/docker.testutil.ts";
import { eventFileOf, passingTests, wholeRun } from "./event_file.testutil.ts";
import {
  interruptedRun,
  interruptWhen,
  onCall,
  started,
} from "./interrupts.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  assertCleanedUp,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";
import { full } from "./suites.testutil.ts";

const testTimeout = 120_000;

// clean-mocha has a Mocha suite; the stand-in answers the installed manifest.
const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

const only = "package.install,tests.existing,tests.coverage";

// names are the containers the Run made, without the prefix of its ID.
function names(r: StandInRun): string[] {
  const prefix = `jspf-${r.runID}-`;
  return r.docker
    .created()
    .containers.map((n) => (n.startsWith(prefix) ? n.slice(prefix.length) : n));
}

const execution = (r: StandInRun, id: string) =>
  r.report.checks.find((c) => c.check_id === id);

const reportContainers = (r: StandInRun): string[] =>
  names(r).filter((n) => n.startsWith("coveragereport-"));

describe(
  "after an interrupt or the end of the Budget",
  { concurrency: 4 },
  () => {
    test(
      "an interrupt while a Suite runs: the events are read, no coverage report container starts, tests.coverage is cancelled and the Run exits 130",
      { timeout: testTimeout },
      async (t) => {
        const original = copyProject(t, "clean-mocha");

        const r = await interruptedRun(
          t,
          ["test", original, "--only", only],
          {
            containers: [
              installedMocha,
              eventFileOf(passingTests(2)),
              { match: { name: "tests-c-0002" }, hang: true },
            ],
          },
          /-tests-c-0002$/,
        );

        assert.equal(r.code, 130, r.stderr);
        assert.equal(r.report.run.status, "cancelled");
        assert.equal(execution(r, "tests.coverage")?.status, "cancelled");
        assert.equal(execution(r, "tests.coverage")?.reason_code, "cancelled");
        assert.deepEqual(
          reportContainers(r),
          [],
          "a coverage report container started after the interrupt",
        );
        // The test results that were read are in the Report.
        assert.equal(full(r).summary.test_cases.passed, 2);
        assert.deepEqual(check(r.reportDir), []);
        assertCleanedUp(r);
      },
    );

    // The copy of the event file out of the Suite's events container never ends.
    const eventsCopyHangs = { match: "cp *events-c-0002*", hang: true };

    test(
      "an interrupt while the events are copied out: the reading ends at its limit after an interrupt, not at the minute of a normal Run, and no coverage report starts",
      { timeout: testTimeout },
      async (t) => {
        const original = copyProject(t, "clean-mocha");
        const scenario = {
          calls: [eventsCopyHangs],
          containers: [
            installedMocha,
            { match: { name: "tests-c-0002" }, hang: true },
          ],
        };
        const docker = standInDocker(t, scenario);
        const interrupts = interruptWhen(t, docker, started(/-tests-c-0002$/));
        let interruptedAt = 0;
        onCall(t, docker, started(/-tests-c-0002$/), () => {
          interruptedAt = Date.now();
        });
        // A normal Run reads for a minute; after an interrupt it reads for this.
        const afterInterruptMs = 1_000;

        const r = await standInRun(
          t,
          ["test", original, "--only", only],
          scenario,
          {
            docker,
            signal: interrupts.signal,
            limits: { readEventsAfterInterruptMs: afterInterruptMs },
          },
        );
        const waited = Date.now() - interruptedAt;

        assert.ok(interruptedAt > 0, "the Suite never started");
        assert.ok(
          r.docker.lines().some((l) => l.startsWith("cp ")),
          "the events were never copied",
        );
        assert.equal(r.code, 130, r.stderr);
        // The reading used its whole limit, and the Run ended long before a
        // normal Run's minute would have passed.
        assert.ok(
          waited >= afterInterruptMs,
          `the Run ended after ${String(waited)} ms`,
        );
        assert.ok(waited < 30_000, `the Run took ${String(waited)} ms to end`);
        assert.equal(execution(r, "tests.coverage")?.status, "cancelled");
        assert.deepEqual(reportContainers(r), []);
        assert.deepEqual(check(r.reportDir), []);
        assertCleanedUp(r);
      },
    );

    test(
      "an interrupt that comes while the events of a Suite that ended are being copied shortens that reading to its limit after an interrupt",
      { timeout: testTimeout },
      async (t) => {
        const original = copyProject(t, "clean-mocha");
        // The Suite ends by itself; the copy of its events then never ends.
        const scenario = {
          calls: [eventsCopyHangs],
          containers: [installedMocha],
        };
        const docker = standInDocker(t, scenario);
        const copying = (line: string): boolean =>
          line.startsWith("cp ") && line.includes("events-c-0002");
        const interrupts = interruptWhen(t, docker, copying);
        let interruptedAt = 0;
        onCall(t, docker, copying, () => {
          interruptedAt = Date.now();
        });
        const afterInterruptMs = 1_000;

        const r = await standInRun(
          t,
          ["test", original, "--only", only],
          scenario,
          {
            docker,
            signal: interrupts.signal,
            limits: { readEventsAfterInterruptMs: afterInterruptMs },
          },
        );
        const waited = Date.now() - interruptedAt;

        assert.ok(interruptedAt > 0, "the events were never copied");
        assert.equal(r.code, 130, r.stderr);
        assert.ok(
          waited >= afterInterruptMs,
          `the Run ended after ${String(waited)} ms`,
        );
        assert.ok(waited < 30_000, `the Run took ${String(waited)} ms to end`);
        assert.deepEqual(reportContainers(r), []);
        assertCleanedUp(r);
      },
    );

    test(
      "a Budget that ends while a Suite runs: the events are read within the limit after the Budget, no coverage report starts, tests.coverage is budget_exhausted and the Report is written inside the reserve",
      { timeout: testTimeout },
      async (t) => {
        const original = copyProject(t, "clean-mocha");
        const scenario = {
          calls: [eventsCopyHangs],
          containers: [
            installedMocha,
            { match: { name: "tests-c-0002" }, hang: true },
          ],
        };

        // How long this machine takes to bring a Run to the Suite that hangs: a
        // first Run goes that far and is cancelled. The Budget of the Run under
        // test is a multiple of it (the method of limits.test.ts).
        const began = Date.now();
        let toHangMs = 0;
        const first = new AbortController();
        await standInRun(t, ["test", original, "--only", only], scenario, {
          signal: first.signal,
          limits: { readEventsAfterInterruptMs: 100 },
          onStderrLine: (line) => {
            if (toHangMs === 0 && line.includes("running tests.existing")) {
              toHangMs = Date.now() - began;
              first.abort();
            }
          },
        });
        assert.ok(toHangMs > 0, "the first Run never reached tests.existing");
        const afterBudgetMs = 1_000;
        // Every step after the end of the work uses its whole limit: the copy of
        // the events hangs, and the cleanup comes after it, inside the reserve.
        const reserveMs = Math.max(3_000, 3 * toHangMs) + afterBudgetMs;
        const budgetMs = reserveMs + Math.max(3_000, 3 * toHangMs);

        const r = await standInRun(
          t,
          [
            "test",
            original,
            "--only",
            only,
            "--budget",
            `${String(budgetMs)}ms`,
          ],
          scenario,
          {
            limits: {
              reserveMs,
              minimumWorkMs: 1_000,
              readEventsAfterBudgetMs: afterBudgetMs,
            },
          },
        );

        assert.equal(
          execution(r, "tests.existing")?.status,
          "budget_exhausted",
        );
        assert.equal(
          execution(r, "tests.coverage")?.status,
          "budget_exhausted",
        );
        assert.equal(
          execution(r, "tests.coverage")?.reason_code,
          "budget_exhausted",
        );
        assert.ok(
          r.docker.lines().some((l) => l.startsWith("cp ")),
          "the events were never copied",
        );
        assert.deepEqual(reportContainers(r), []);
        // The reading gave up at its limit: the Run lasted past the end of the
        // work by about that, and the Report was still written before the Budget
        // ended.
        const workEndsMs = budgetMs - reserveMs;
        assert.ok(
          r.report.run.duration_ms >= workEndsMs + afterBudgetMs - 1_000,
          `the Run took ${String(r.report.run.duration_ms)} ms`,
        );
        assert.ok(
          r.report.run.duration_ms < budgetMs,
          `the Run took ${String(r.report.run.duration_ms)} ms of its ${String(budgetMs)} ms`,
        );
        assert.deepEqual(check(r.reportDir), []);
        assertCleanedUp(r);
      },
    );

    test(
      "a Budget that ends while the coverage report is built cuts the report short: the Report is written inside the reserve, not after the five minutes of the report",
      { timeout: testTimeout },
      async (t) => {
        const original = copyProject(t, "clean-mocha");
        const scenario = {
          containers: [
            installedMocha,
            eventFileOf(wholeRun(2)),
            { match: { name: "coveragereport-c-0002" }, hang: true },
          ],
        };

        // How long this machine takes to bring a Run to the coverage report: a
        // first Run goes that far and is interrupted there.
        const began = Date.now();
        await interruptedRun(
          t,
          ["test", original, "--only", only],
          scenario,
          /-coveragereport-c-0002$/,
        );
        const toHangMs = Date.now() - began;
        const reserveMs = Math.max(3_000, 3 * toHangMs);
        const budgetMs = reserveMs + Math.max(4_000, 3 * toHangMs);

        const r = await standInRun(
          t,
          [
            "test",
            original,
            "--only",
            only,
            "--budget",
            `${String(budgetMs)}ms`,
          ],
          scenario,
          { limits: { reserveMs, minimumWorkMs: 1_000 } },
        );

        assert.ok(
          names(r).some((n) => n.startsWith("coveragereport-")),
          "the coverage report never started",
        );
        assert.equal(
          execution(r, "tests.coverage")?.status,
          "budget_exhausted",
        );
        assert.equal(full(r).summary.test_cases.passed, 2);
        assert.ok(
          r.report.run.duration_ms < budgetMs,
          `the Run took ${String(r.report.run.duration_ms)} ms of its ${String(budgetMs)} ms`,
        );
        assert.deepEqual(check(r.reportDir), []);
        assertCleanedUp(r);
      },
    );

    test("the limits of a Run that is over fit the 60 second reserve: reading the events may use 10 seconds after an interrupt and 20 after the end of the Budget, a normal Run a minute", () => {
      assert.equal(defaultLimits.readEventsMs, 60_000);
      assert.equal(defaultLimits.readEventsAfterInterruptMs, 10_000);
      assert.equal(defaultLimits.readEventsAfterBudgetMs, 20_000);
      assert.ok(
        defaultLimits.readEventsAfterBudgetMs <= defaultLimits.reserveMs / 3,
      );
    });
  },
);
