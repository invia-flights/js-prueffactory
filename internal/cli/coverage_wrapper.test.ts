import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 17, ticket 09; finding T12): the
// process of a Suite does no work for coverage after the runner ends. c8
// merges and converts all raw coverage after its child ends, whatever
// reporter it has, and the host's waiting time after the end marker counts
// that work against the project's process (`process-did-not-exit`). So the
// Suite's container runs the runner itself, with Node writing the raw
// coverage by its own switch, and the one `c8 report` stays a container of
// its own.

const testTimeout = 120_000;

const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

interface Execution {
  check_id: string;
  command: string[];
}

function run(
  t: TestContext,
  containers: readonly ContainerAnswer[] = [],
): Promise<StandInRun> {
  const original = copyProject(t, "clean-mocha");
  return standInRun(
    t,
    ["test", original, "--only", "tests.existing,tests.coverage"],
    { containers: [installedMocha, ...containers] },
  );
}

/** the `docker` calls that started the Suite's container, as text */
function suiteCalls(r: StandInRun): string[] {
  return r.docker.lines().filter((l) => l.includes("mocha.js --reporter"));
}

describe("coverage without a wrapper", { concurrency: 4 }, () => {
  test(
    "the Suite's process is the runner itself: no c8 stands around it and the command of the Report is the runner's",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(t);

      assert.notEqual(r.reportDir, "", r.stderr);
      const executions = (
        JSON.parse(readFileSync(join(r.reportDir, "report.json"), "utf8")) as {
          checks: Execution[];
        }
      ).checks;
      for (const id of ["tests.existing", "tests.coverage"]) {
        const command =
          executions.find((c) => c.check_id === id)?.command ?? [];
        assert.equal(command[0], "node", id);
        assert.ok(
          command.every((word) => !word.endsWith("/c8/bin/c8.js")),
          `${id} runs ${command.join(" ")}`,
        );
        assert.ok(
          command.some((word) => word.endsWith("/mocha/bin/mocha.js")),
          `${id} runs ${command.join(" ")}`,
        );
      }
    },
  );

  test(
    "the raw coverage of the Suite goes to the shared volume by Node's own switch, and the report over it is a container of its own",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(t);

      const calls = suiteCalls(r);
      assert.equal(calls.length > 0, true, r.docker.lines().join("\n"));
      for (const call of calls) {
        assert.match(call, /NODE_V8_COVERAGE=\/jspf-cov\/tmp/);
        assert.match(call, /\/jspf-cov\b/);
        assert.ok(!call.includes("c8.js"), call);
        assert.ok(!call.includes("/jspf/c8.json"), call);
      }
      // The report over all raw coverage is a container of its own, with c8.
      const report = r.docker
        .lines()
        .filter((l) => l.includes("c8.js") && l.includes("report"));
      assert.equal(report.length, 1, r.docker.lines().join("\n"));
    },
  );

  // Follow-up of ticket 04: a Suite whose container the Check's time limit
  // stopped has no container result, and its process did not end by itself, so
  // Node wrote no coverage. The report over the empty volume would list every
  // file with 0 hits.
  const zeroSummary = JSON.stringify({
    total: {
      lines: { total: 10, covered: 0, skipped: 0, pct: 0 },
      statements: { total: 10, covered: 0, skipped: 0, pct: 0 },
      functions: { total: 2, covered: 0, skipped: 0, pct: 0 },
      branches: { total: 2, covered: 0, skipped: 0, pct: 0 },
    },
    "/work/src/index.js": {
      lines: { total: 10, covered: 0, skipped: 0, pct: 0 },
      statements: { total: 10, covered: 0, skipped: 0, pct: 0 },
      functions: { total: 2, covered: 0, skipped: 0, pct: 0 },
      branches: { total: 2, covered: 0, skipped: 0, pct: 0 },
    },
  });

  test(
    "a Suite that ran into its time limit has no coverage numbers, never 0 %",
    { timeout: testTimeout },
    async (t) => {
      const original = copyProject(t, "clean-mocha");

      const r = await standInRun(
        t,
        ["test", original, "--only", "tests.existing,tests.coverage"],
        {
          containers: [
            installedMocha,
            { match: { cmd: "mocha.js --reporter" }, hang: true },
            {
              match: { cmd: "/jspf-cov/report/coverage-summary.json" },
              stdout: zeroSummary,
            },
            {
              match: { cmd: "/jspf-cov/report/coverage-final.json" },
              stdout: "{}",
            },
          ],
        },
        { limits: { suiteRunMs: 5_000 } },
      );

      assert.notEqual(r.reportDir, "", r.stderr);
      const s = JSON.parse(
        readFileSync(join(r.reportDir, "report.json"), "utf8"),
      ) as {
        checks: {
          check_id: string;
          status: string;
          reason_code: string | null;
        }[];
        metrics: { check_id: string; name: string; value: number | null }[];
      };
      assert.equal(
        s.checks.find((c) => c.check_id === "tests.existing")?.status,
        "timed_out",
      );
      const coverage = s.checks.find((c) => c.check_id === "tests.coverage");
      assert.equal(coverage?.status, "timed_out", r.stderr);
      assert.equal(coverage.reason_code, "timeout");
      const metrics = s.metrics.filter((m) => m.check_id === "tests.coverage");
      assert.equal(metrics.length, 3);
      for (const m of metrics) {
        assert.equal(m.value, null, m.name);
      }
    },
  );

  test(
    "a Run that was cancelled while the Suite ran has no coverage numbers, never 0 %",
    { timeout: testTimeout },
    async (t) => {
      const original = copyProject(t, "clean-mocha");
      const abort = new AbortController();

      const r = await standInRun(
        t,
        ["test", original, "--only", "tests.existing,tests.coverage"],
        {
          containers: [
            installedMocha,
            { match: { cmd: "mocha.js --reporter" }, hang: true },
            {
              match: { cmd: "/jspf-cov/report/coverage-summary.json" },
              stdout: zeroSummary,
            },
            {
              match: { cmd: "/jspf-cov/report/coverage-final.json" },
              stdout: "{}",
            },
          ],
        },
        {
          signal: abort.signal,
          onStderrLine: (line) => {
            if (line.includes("running tests.coverage")) {
              setTimeout(() => {
                abort.abort();
              }, 1_500);
            }
          },
        },
      );

      assert.notEqual(r.reportDir, "", r.stderr);
      const s = JSON.parse(
        readFileSync(join(r.reportDir, "report.json"), "utf8"),
      ) as {
        checks: { check_id: string; status: string }[];
        metrics: { check_id: string; name: string; value: number | null }[];
      };
      assert.equal(
        s.checks.find((c) => c.check_id === "tests.coverage")?.status,
        "cancelled",
        r.stderr,
      );
      for (const m of s.metrics.filter(
        (m) => m.check_id === "tests.coverage",
      )) {
        assert.equal(m.value, null, m.name);
      }
    },
  );
});
