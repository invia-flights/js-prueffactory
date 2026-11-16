import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import type { Limits } from "../limits/limits.ts";
import type { Scenario } from "../testkit/docker.testutil.ts";
import {
  eventsFilePath,
  passingTests,
  wholeRun,
} from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { full, type Full, type Execution } from "./suites.testutil.ts";

// Seam A with the stand-in docker (spec 17, ticket 06; findings E8, T2): every
// Suite run has its own time limit, and a Suite whose first run ended
// `timed_out` is not run again. npm-run-chain has two Mocha Suites,
// `test:unit` and `test:api`. The test container of the first Suite is
// tests-c-0002, the one of the second tests-c-0002-s2; a repeat run adds
// -run<N> to the name. The limit of a Suite run is shortened through the table
// of limits and the stand-in's containers wait for a part of it.

const existing = "tests.existing";
const flaky = "tests.flaky";
const rejections = "runtime.unhandled-rejections";
const unit = "test:unit";
const api = "test:api";

// A Suite run waits two thirds of the limit of a Suite run, so that two of
// them are longer than that limit together and each is shorter than it. The
// limit leaves more than a second to everything else a run does, which the
// stand-in answers in a few milliseconds.
const limitMs = 3_600;
const twoThirdsMs = 2_400;
const testTimeout = 120_000;

const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"name":"mocha","version":"10.8.2","bin":"./bin/mocha.js"}',
};

type ContainerAnswers = NonNullable<Scenario["containers"]>;

/** events answers the copy of the event file of a Suite run: a finished run of two tests. */
function events(suffix: string): ContainerAnswers[number] {
  return {
    match: { name: `events-c-0002${suffix}` },
    files: { [eventsFilePath]: wholeRun(2) },
  };
}

/** suiteContainers answers the event files and the test containers of both Suites, as given. */
function suiteContainers(
  first: Omit<ContainerAnswers[number], "match">,
  second: Omit<ContainerAnswers[number], "match">,
  suffix = "",
): ContainerAnswers {
  return [
    events(suffix),
    events(`-s2${suffix}`),
    { match: { name: `tests-c-0002${suffix}` }, ...first },
    { match: { name: `tests-c-0002-s2${suffix}` }, ...second },
  ];
}

function run(
  t: TestContext,
  checks: string,
  containers: ContainerAnswers,
  limits: Partial<Limits> = { suiteRunMs: limitMs },
  more: string[] = [],
  options: Omit<NonNullable<Parameters<typeof standInRun>[3]>, "limits"> = {},
): Promise<StandInRun> {
  const original = copyProject(t, "npm-run-chain");
  return standInRun(
    t,
    ["test", original, "--only", `package.install,${checks}`, ...more],
    { containers: [installedMocha, ...containers] },
    { limits, ...options },
  );
}

function executionOf(s: Full, checkID: string): Execution {
  const e = s.checks.filter((c) => c.check_id === checkID && c.selected);
  assert.equal(e.length, 1, `one ${checkID} execution`);
  assert.ok(e[0] !== undefined);
  return e[0];
}

/** startedTests are the names of the test containers the Run started, in the order of the record. */
function startedTests(r: StandInRun): string[] {
  return r.docker
    .created()
    .containers.map((n) => /(?:^|-)(tests-c-0002.*)$/.exec(n)?.[1])
    .filter((n) => n !== undefined);
}

describe("the time limit of one Suite run", { concurrency: 4 }, () => {
  test(
    "a package with two Suites that each take two thirds of the limit of a Suite run completes both Suites",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(
        t,
        existing,
        suiteContainers({ delayMs: twoThirdsMs }, { delayMs: twoThirdsMs }),
      );

      const s = full(r);
      const e = executionOf(s, existing);
      assert.equal(e.status, "completed", `${r.stderr}\n${e.reason ?? ""}`);
      assert.equal(e.reason_code, null);
      assert.deepEqual(startedTests(r), ["tests-c-0002", "tests-c-0002-s2"]);
      assert.deepEqual(
        s.inventory.test_suites.map((x) => [x.suite, x.run, x.passed]),
        [
          [unit, 2, 2],
          [api, 2, 2],
        ],
      );
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(check(r.reportDir), []);
    },
  );

  test(
    "with a Budget shorter than the sum of the limits of two Suite runs, the Budget ends tests.existing as budget_exhausted and not a Suite limit",
    { timeout: testTimeout },
    async (t) => {
      // How long this machine takes to bring a Run to its first Suite (the
      // preparation): a first Run goes that far and is cancelled. The Budget
      // of the Run under test is made of it (the method of results_after_end).
      // The first Suite takes half a second; the work of the Budget ends
      // slack milliseconds after the second Suite starts, and a Suite run is
      // allowed twice that, so the second Suite meets the end of the Budget
      // before its own limit, and the sum of the limits is longer than the
      // Budget. One limit for the whole execution would end it before the
      // Budget.
      const began = Date.now();
      let toSuiteMs = 0;
      const first = new AbortController();
      await run(
        t,
        existing,
        suiteContainers({}, { hang: true }),
        { readEventsAfterInterruptMs: 100 },
        [],
        {
          signal: first.signal,
          onStderrLine: (line) => {
            if (toSuiteMs === 0 && line.includes("running tests.existing")) {
              toSuiteMs = Date.now() - began;
              first.abort();
            }
          },
        },
      );
      assert.ok(toSuiteMs > 0, "the first Run never reached tests.existing");
      const delayMs = 500;
      const slackMs = Math.max(3_000, 3 * toSuiteMs);
      const reserveMs = 1_000;
      const workMs = toSuiteMs + delayMs + slackMs;
      const r = await run(
        t,
        existing,
        suiteContainers({ delayMs }, { hang: true }),
        { suiteRunMs: 2 * slackMs, reserveMs, minimumWorkMs: 1_000 },
        ["--budget", `${String(workMs + reserveMs)}ms`],
      );

      const e = executionOf(full(r), existing);
      assert.equal(e.status, "budget_exhausted", r.stderr);
      assert.equal(e.reason_code, "budget_exhausted");
      assert.deepEqual(startedTests(r), ["tests-c-0002", "tests-c-0002-s2"]);
      r.docker.assertNothingLeft();
      assert.equal(r.code, 2);
      assert.deepEqual(check(r.reportDir), []);
    },
  );

  // What the Run starts for the repeats of the Suite test:api, which does not
  // time out: three finished runs of two tests.
  const repeatsOfApi = [
    events("-s2-run2"),
    events("-s2-run3"),
    events("-s2-run4"),
  ];

  const repeatChecks = `${existing},${flaky},${rejections}`;

  /** startedNotEnded is the event file of a run that wrote tests and never its end event. */
  const startedNotEnded = {
    match: { name: "events-c-0002" },
    files: { [eventsFilePath]: passingTests(2) },
  };

  test(
    "a Suite whose first run timed out is not run again by tests.flaky or runtime.unhandled-rejections, which end partial with suite_not_repeated and name it, while the other Suite is repeated",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(
        t,
        repeatChecks,
        [
          // The first Suite hangs after it wrote tests, and the Run stops it at the limit.
          startedNotEnded,
          ...suiteContainers({ hang: true }, {}).slice(1),
          ...repeatsOfApi,
        ],
        { suiteRunMs: 2_500 },
      );

      const s = full(r);
      const first = executionOf(s, existing);
      assert.equal(first.status, "timed_out", r.stderr);
      assert.equal(first.reason_code, "timeout");
      for (const id of [flaky, rejections]) {
        const e = executionOf(s, id);
        assert.equal(e.status, "partial", `${id}: ${r.stderr}`);
        assert.equal(e.reason_code, "suite_not_repeated");
        assert.ok(
          e.reason?.includes(`\`${unit}\``),
          `${id}: ${e.reason ?? ""}`,
        );
        assert.ok(
          !e.reason?.includes(`\`${api}\``),
          `${id}: ${e.reason ?? ""}`,
        );
      }
      // The call record: no further container for test:unit, and the runs of
      // test:api as before (two of tests.flaky, one of the strict run).
      assert.deepEqual(startedTests(r), [
        "tests-c-0002",
        "tests-c-0002-s2",
        "tests-c-0002-s2-run2",
        "tests-c-0002-s2-run3",
        "tests-c-0002-s2-run4",
      ]);
      assert.equal(
        s.metrics.find((m) => m.check_id === flaky && m.name === "flaky_tests")
          ?.value,
        0,
      );
      assert.equal(r.code, 2, r.stderr);
      assert.deepEqual(check(r.reportDir), []);
    },
  );

  test(
    "a package whose only Suite timed out is not repeated and both Checks end timed_out with the reason of the first run",
    { timeout: testTimeout },
    async (t) => {
      const original = copyProject(t, "clean-mocha");

      const r = await standInRun(
        t,
        ["test", original, "--only", `package.install,${repeatChecks}`],
        {
          containers: [
            installedMocha,
            startedNotEnded,
            { match: { name: "tests-c-0002" }, hang: true },
          ],
        },
        { limits: { suiteRunMs: 2_500 } },
      );

      const s = full(r);
      for (const id of [existing, flaky, rejections]) {
        const e = executionOf(s, id);
        assert.equal(e.status, "timed_out", `${id}: ${r.stderr}`);
        assert.equal(e.reason_code, "timeout");
        assert.match(e.reason ?? "", /time limit/);
      }
      assert.deepEqual(startedTests(r), ["tests-c-0002"]);
      r.docker.assertNothingLeft();
      assert.equal(r.code, 2, r.stderr);
      assert.deepEqual(check(r.reportDir), []);
    },
  );
});
