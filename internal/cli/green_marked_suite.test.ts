// Seam A with the stand-in docker: a Suite that carries a Service mark and in
// which no test and no hook failed is `completed`, and a Suite with a failure
// stays `partial` (spec honest-test-results, ticket 16, finding T6). The mark
// exists to excuse failures that the Run caused; with no failure there is
// nothing to excuse, so the Pass rate is a real measurement. The Limitation
// stays and says that nothing failed.
//
// The project is clean-mocha with one compose file and one env file of the
// test's own. Either `minio` (an unknown image, so the Run does not start it)
// or `migrate` (an Init service that prepares `postgres`, which the Run does
// start) is named as a host by test/.test.env, which marks the Suite.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import type { Limits } from "../limits/limits.ts";
import type { Scenario } from "../testkit/docker.testutil.ts";
import {
  eventFileOf,
  eventTestFile,
  foundLine,
  resultLine,
  endLine,
} from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { type Full, writeFiles } from "./suites.testutil.ts";
import { benchmarkPartOf, type Whole } from "./whole.testutil.ts";

const existing = "tests.existing";
const only = `package.install,${existing}`;

// What a project of this kind says about its Service.
interface Kind {
  name: string;
  code: string;
  compose: string;
  envFile: string;
  limitationWords: string[];
}

const missing: Kind = {
  name: "service_not_started",
  code: "service_not_started",
  compose: `services:
  redis:
    image: valkey/valkey:8.1-alpine
  minio:
    image: quay.io/minio/minio:latest
`,
  envFile: "HOST=http://minio:9000/x\n",
  limitationWords: ["compose Service minio", "did not start"],
};

const init: Kind = {
  name: "init_service_not_started",
  code: "init_service_not_started",
  compose: `services:
  postgres:
    image: postgres:17-alpine
  migrate:
    build: .
    command: npm run migrate
    depends_on:
      - postgres
`,
  envFile: "DATABASE_URL=postgres://postgres@postgres:5432/postgres\n",
  limitationWords: ["Init service migrate", "npm run migrate"],
};

const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

const hookFail = JSON.stringify({
  ev: "hook_fail",
  title: '"before all" hook in "generated suite"',
  hookType: "before all",
  scope: "generated suite",
  scopePath: ["generated suite"],
  file: eventTestFile,
  err: { name: "Error", message: "hook boom", stack: "Error: hook boom" },
});

const failedResult = JSON.stringify({
  ev: "result",
  id: 2,
  outcome: "failed",
  duration: 1,
  err: {
    name: "AssertionError",
    message: "1 !== 2",
    stack: `AssertionError: 1 !== 2\n    at Context.<anonymous> (${eventTestFile}:4:10)`,
  },
  file: eventTestFile,
  title: "test 2",
  fullTitle: "generated suite test 2 passes",
  suitePath: ["generated suite"],
});

/** events is the event file of a Suite that found two tests and ended. */
function events(...lines: string[]): Scenario {
  const body = lines.map((l) => l + "\n").join("");
  return {
    containers: [
      installedMocha,
      {
        match: { cmd: "mocha.js --reporter" },
        exit: lines.some((l) => l.includes("fail")) ? 1 : 0,
      },
      eventFileOf(Buffer.from(body)),
      // the repeat runs of tests.flaky
      eventFileOf(Buffer.from(body), 2),
      eventFileOf(Buffer.from(body), 3),
      // the strict run of runtime.unhandled-rejections
      eventFileOf(Buffer.from(body), 4),
    ],
  };
}

const allGreen = [
  foundLine(1).trim(),
  resultLine(1).trim(),
  foundLine(2).trim(),
  resultLine(2).trim(),
  endLine.trim(),
];

// osvAnswer is osv-scanner's report for a scan that saw every package of the
// lockfile and found no advisory, so that a benchmark Run measures the
// vulnerabilities part too.
function osvAnswer(original: string): NonNullable<Scenario["containers"]> {
  const lock = JSON.parse(
    readFileSync(join(original, "package-lock.json"), "utf8"),
  ) as { packages: Record<string, { version?: string }> };
  const packages = Object.entries(lock.packages)
    .filter(([key, e]) => key !== "" && e.version !== undefined)
    .map(([key, e]) => ({
      package: {
        name: key.slice(key.lastIndexOf("node_modules/") + 13),
        version: e.version,
        ecosystem: "npm",
      },
    }));
  return [
    {
      match: { image: "osv-scanner", cmd: "--format json" },
      stdout: JSON.stringify({
        results: [
          {
            source: { path: "/scan/package-lock.json", type: "lockfile" },
            packages,
          },
        ],
      }),
    },
  ];
}

/** run copies clean-mocha, marks its Suite as the kind says and runs it. */
async function run(
  t: TestContext,
  kind: Kind,
  scenario: Scenario,
  mode = "test",
  limits: Partial<Limits> = {},
): Promise<{ r: StandInRun; s: Full; whole: Whole }> {
  const original = copyProject(t, "clean-mocha");
  writeFileSync(join(original, "docker-compose.yml"), kind.compose);
  writeFiles(original, { "test/.test.env": kind.envFile });
  const args =
    mode === "benchmark" ? [mode, original] : [mode, original, "--only", only];
  const r = await standInRun(
    t,
    args,
    {
      ...scenario,
      containers: [...osvAnswer(original), ...(scenario.containers ?? [])],
    },
    { limits },
  );
  assert.notEqual(r.reportDir, "", r.stderr);
  const text = readFileSync(join(r.reportDir, "report.json"), "utf8");
  return { r, s: JSON.parse(text) as Full, whole: JSON.parse(text) as Whole };
}

for (const kind of [missing, init]) {
  test(`${kind.name}: a marked Suite whose tests all passed is completed, keeps its Limitation, and the Benchmark has a Pass rate and a score`, async (t) => {
    const { r, s, whole } = await run(
      t,
      kind,
      events(...allGreen),
      "benchmark",
    );

    const e = s.checks.find((c) => c.check_id === existing && c.selected);
    assert.ok(e, "no tests.existing execution");
    assert.equal(e.status, "completed", String(e.reason));
    assert.equal(e.reason_code, null);
    assert.equal(e.gate, 0);
    assert.equal(s.summary.test_cases.passed, 2);
    assert.equal(s.summary.test_cases.failed, 0);

    const marks = s.limitations.filter((l) => l.reason_code === kind.code);
    assert.equal(marks.length, 1, JSON.stringify(s.limitations));
    const l = marks[0];
    assert.ok(l);
    assert.equal(l.check_id, existing);
    for (const want of [
      ...kind.limitationWords,
      "No test or hook of the suite failed",
    ]) {
      assert.ok(l.message.includes(want), `${l.message} lacks ${want}`);
    }
    assert.ok(
      !l.message.includes("is partial"),
      `the Limitation says tests.existing is partial: ${l.message}`,
    );

    const pass = benchmarkPartOf(whole, "pass_rate");
    assert.equal(pass.state, "measured", JSON.stringify(pass));
    assert.equal(pass.raw_value, 100);
    assert.notEqual(pass.score, null);
    const unmeasured = whole.benchmark.areas.flatMap((a) =>
      a.parts
        .filter((x) => x.state !== "measured" && x.state !== "not_applicable")
        .map((x) => `${a.id}/${x.id}: ${x.state} ${String(x.reason)}`),
    );
    assert.equal(whole.benchmark.status, "computed", unmeasured.join("; "));
    assert.notEqual(whole.benchmark.score, null, "the attempt has no score");
    assert.deepEqual(check(r.reportDir), []);
    assert.deepEqual(whole.benchmark.gate_finding_ids, []);
  });

  test(`${kind.name}: a marked Suite with a failing test stays partial, the failure is suspected and no Gate`, async (t) => {
    const { r, s } = await run(
      t,
      kind,
      events(
        foundLine(1).trim(),
        resultLine(1).trim(),
        foundLine(2).trim(),
        failedResult,
        endLine.trim(),
      ),
    );

    const e = s.checks.find((c) => c.check_id === existing && c.selected);
    assert.equal(e?.status, "partial", String(e?.reason));
    assert.equal(e.reason_code, kind.code);
    assert.equal(e.gate, 0);
    const f = s.findings.find((x) => x.rule_id === "test-failed");
    assert.ok(f, JSON.stringify(s.findings.map((x) => x.rule_id)));
    assert.equal(f.gate, false);
    assert.equal(f.confidence, "suspected");
    const l = s.limitations.find((x) => x.reason_code === kind.code);
    assert.ok(l?.message.includes("tests.existing is partial"), l?.message);
    assert.equal(r.code, 2, r.stderr);
  });

  test(`${kind.name}: a marked Suite with a failing hook stays partial, the failure is suspected and no Gate`, async (t) => {
    const { r, s } = await run(
      t,
      kind,
      events(foundLine(1).trim(), hookFail, endLine.trim()),
    );

    const e = s.checks.find((c) => c.check_id === existing && c.selected);
    assert.equal(e?.status, "partial", String(e?.reason));
    assert.equal(e.reason_code, kind.code);
    assert.equal(e.gate, 0);
    const f = s.findings.find((x) => x.rule_id === "hook-failed");
    assert.ok(f, JSON.stringify(s.findings.map((x) => x.rule_id)));
    assert.equal(f.gate, false);
    assert.equal(f.confidence, "suspected");
    assert.equal(r.code, 2, r.stderr);
  });
}

// A marked Suite whose only failure is not a failed test or hook (the
// process lost its results, ran out of memory or ran into its time limit) is
// no green Suite either: tests.existing is partial for its own reason, and
// the Limitation must not say that it is completed and that the Benchmark
// measures the Pass rate.
const cutAfterOne = Buffer.from(
  [foundLine(1), foundLine(2), resultLine(1)].join(""),
);

interface Ending {
  name: string;
  containers: NonNullable<Scenario["containers"]>;
  limits?: Partial<Limits>;
  status: string;
  reasonCode: string;
  /** gate is the rule of the Gate Finding the Suite keeps. */
  gate?: string;
}

const endings: Ending[] = [
  {
    name: "whose run ended but lost its failing test (exit code 1, no failure recorded)",
    containers: [
      installedMocha,
      { match: { cmd: "mocha.js --reporter" }, exit: 1 },
      eventFileOf(Buffer.from(allGreen.map((l) => l + "\n").join(""))),
    ],
    status: "partial",
    reasonCode: "test_results_incomplete",
    gate: "test-failures-not-recorded",
  },
  {
    name: "that ran out of memory",
    containers: [
      installedMocha,
      { match: { name: "tests-c-0002" }, exit: 137, oomKilled: true },
      eventFileOf(cutAfterOne),
    ],
    status: "partial",
    reasonCode: "out_of_memory",
  },
  {
    name: "that ran into its time limit",
    containers: [
      installedMocha,
      { match: { name: "tests-c-0002" }, hang: true },
      eventFileOf(cutAfterOne),
    ],
    limits: { suiteRunMs: 3_000 },
    status: "timed_out",
    reasonCode: "timeout",
  },
];

for (const kind of [missing, init]) {
  for (const ending of endings) {
    test(`${kind.name}: a marked Suite ${ending.name} stays partial for its own reason and its Limitation does not say that tests.existing is completed`, async (t) => {
      const { s } = await run(
        t,
        kind,
        { containers: ending.containers },
        "test",
        ending.limits,
      );

      const e = s.checks.find((c) => c.check_id === existing && c.selected);
      assert.ok(e, "no tests.existing execution");
      assert.equal(e.status, ending.status, String(e.reason));
      assert.equal(e.reason_code, ending.reasonCode);
      // The Run marks only a Suite that ran to its end: a Suite in one of
      // these states gets no mark, and no Limitation may claim that
      // tests.existing is completed and has a Pass rate.
      for (const l of s.limitations.filter(
        (x) => x.reason_code === kind.code,
      )) {
        assert.ok(
          !l.message.includes("tests.existing is completed") &&
            !l.message.includes("the Benchmark measures the Pass rate"),
          l.message,
        );
      }
      if (ending.gate !== undefined) {
        assert.ok(
          s.findings.some((f) => f.rule_id === ending.gate && f.gate),
          JSON.stringify(s.findings.map((f) => f.rule_id)),
        );
      }
    });
  }
}
