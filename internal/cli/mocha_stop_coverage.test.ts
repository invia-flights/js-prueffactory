import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import type { Limits } from "../limits/limits.ts";
import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 17, ticket 04; finding T3): a Mocha
// process that does not exit is ended by the reporter, and coverage that Node
// could not write reads as not measured, never as 0 %. The reporter's own
// timer is tested at the helper seam (test_events_mocha_stop.test.ts) and by
// the open-handles Docker test; here the stand-in plays what the container
// leaves behind.

const testTimeout = 120_000;

// The test file the suite of clean-mocha runs, as the reporter writes it.
const testFile = "/work/test/add.test.js";
const testEvents = [
  {
    ev: "found",
    id: 1,
    file: testFile,
    title: "adds",
    fullTitle: "adds",
    suitePath: [],
    focused: false,
  },
  {
    ev: "result",
    id: 1,
    outcome: "passed",
    duration: 1,
    err: null,
    file: testFile,
    title: "adds",
    fullTitle: "adds",
    suitePath: [],
  },
];

function eventFile(...more: object[]): string {
  return [...testEvents, ...more].map((e) => JSON.stringify(e) + "\n").join("");
}

const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

// What c8 reports when no line ran: both files are listed with 0 hits, as the
// report of a process that Node did not let write its coverage data.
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
const zeroFiles = JSON.stringify({
  "/work/src/index.js": {
    path: "/work/src/index.js",
    fnMap: {
      "0": {
        name: "add",
        decl: { start: { line: 1, column: 9 }, end: { line: 1, column: 12 } },
        loc: { start: { line: 1, column: 0 }, end: { line: 3, column: 1 } },
      },
    },
    f: { "0": 0 },
  },
});

/** the container of the c8 report and the two reads of its files */
const coverageAnswers = [
  {
    match: { cmd: "/jspf-cov/report/coverage-summary.json" },
    stdout: zeroSummary,
  },
  {
    match: { cmd: "/jspf-cov/report/coverage-final.json" },
    stdout: zeroFiles,
  },
];

const eventsAnswer = (events: string): readonly ContainerAnswer[] => [
  {
    match: { name: "events-c-0002" },
    files: { "/jspf-out/events.jsonl": events },
  },
];

interface CoverageReport {
  checks: {
    check_id: string;
    status: string;
    reason_code: string | null;
    reason: string | null;
  }[];
  metrics: {
    check_id: string;
    name: string;
    value: number | null;
    reason: string | null;
  }[];
  artifacts: { id: string; path: string }[];
  findings: { check_id: string; rule_id: string | null; message: string }[];
  limitations: { reason_code: string; check_id: string | null }[];
}

function reportOf(r: StandInRun): CoverageReport {
  assert.notEqual(r.reportDir, "", r.stderr);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as CoverageReport;
}

function run(
  t: TestContext,
  containers: readonly ContainerAnswer[],
  limits: Partial<Limits> = {},
): Promise<StandInRun> {
  const original = copyProject(t, "clean-mocha");
  return standInRun(
    t,
    [
      "test",
      original,
      "--only",
      "package.install,tests.existing,tests.coverage,runtime.warnings",
    ],
    { containers: [installedMocha, ...containers] },
    { limits },
  );
}

// A grace period of the host that is long next to the stand-in's answers and
// short next to the test's own timeout.
const shortGrace: Partial<Limits> = { exitGraceMs: 1_500 };

const stoppedSuite = {
  match: { cmd: "mocha.js --reporter" },
  hang: true,
  printsEndMarker: true,
  stdout: "  1 passing\n",
};

describe("a Mocha process that is stopped", { concurrency: 4 }, () => {
  test(
    "a process that the host had to stop has no coverage numbers: tests.coverage is partial with coverage_not_written, names the Suite and lists no file",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(
        t,
        [
          stoppedSuite,
          ...eventsAnswer(eventFile({ ev: "end", resources: ["Timeout"] })),
          ...coverageAnswers,
        ],
        shortGrace,
      );

      const s = reportOf(r);
      const coverage = s.checks.find((c) => c.check_id === "tests.coverage");
      assert.equal(coverage?.status, "partial", r.stderr);
      assert.equal(coverage.reason_code, "coverage_not_written");
      assert.equal(
        coverage.reason,
        "the test process of Suite scripts.test was stopped from outside, and Node writes coverage data only when a process ends by itself",
      );
      const metrics = s.metrics.filter((m) => m.check_id === "tests.coverage");
      assert.deepEqual(metrics.map((m) => m.name).sort(), [
        "branches",
        "functions",
        "lines",
      ]);
      for (const m of metrics) {
        assert.equal(m.value, null, m.name);
        assert.equal(m.reason, coverage.reason, m.name);
      }
      assert.deepEqual(
        s.artifacts.filter((a) => a.path.includes("tests.coverage")),
        [],
        "no file list for a package that was not measured",
      );
      // The tests themselves ran and passed.
      assert.equal(
        s.checks.find((c) => c.check_id === "tests.existing")?.status,
        "completed",
      );
      assert.deepEqual(check(r.reportDir), []);
      r.docker.assertNothingLeft();
    },
  );

  test(
    "a test process that died has no coverage numbers either",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(t, [
        // SIGKILL, as the kernel's out-of-memory killer or a crash ends it.
        { match: { cmd: "mocha.js --reporter" }, exit: 137 },
        // The reporter never got to its end event.
        ...eventsAnswer(eventFile()),
        ...coverageAnswers,
      ]);

      const s = reportOf(r);
      const coverage = s.checks.find((c) => c.check_id === "tests.coverage");
      assert.equal(coverage?.status, "partial", r.stderr);
      assert.equal(coverage.reason_code, "coverage_not_written");
      assert.match(coverage.reason ?? "", /Suite scripts\.test /);
      for (const m of s.metrics.filter(
        (m) => m.check_id === "tests.coverage",
      )) {
        assert.equal(m.value, null, m.name);
      }
      assert.deepEqual(
        s.artifacts.filter((a) => a.path.includes("tests.coverage")),
        [],
      );
    },
  );

  test(
    "a process that exits by itself keeps its coverage numbers, also when the reporter ended it",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(t, [
        { match: { cmd: "mocha.js --reporter" }, exit: 0 },
        ...eventsAnswer(
          eventFile(
            { ev: "end", resources: ["Timeout"] },
            { ev: "forced_exit", resources: ["Timeout"] },
          ),
        ),
        ...coverageAnswers,
      ]);

      const s = reportOf(r);
      const coverage = s.checks.find((c) => c.check_id === "tests.coverage");
      assert.equal(coverage?.status, "completed", r.stderr);
      assert.equal(coverage.reason_code, null);
      assert.equal(
        s.metrics.filter((m) => m.check_id === "tests.coverage").length,
        3,
      );
      assert.equal(
        s.artifacts.filter((a) => a.path.includes("tests.coverage")).length,
        1,
      );
    },
  );

  test(
    "the reporter's stop and the host's stop both give process-did-not-exit in runtime.warnings",
    { timeout: testTimeout },
    async (t) => {
      const byReporter = await run(t, [
        { match: { cmd: "mocha.js --reporter" }, exit: 0 },
        ...eventsAnswer(
          eventFile(
            { ev: "end", resources: ["Timeout"] },
            { ev: "forced_exit", resources: ["Timeout"] },
          ),
        ),
        ...coverageAnswers,
      ]);
      const byHost = await run(
        t,
        [
          stoppedSuite,
          ...eventsAnswer(eventFile({ ev: "end", resources: ["Timeout"] })),
          ...coverageAnswers,
        ],
        shortGrace,
      );

      for (const [who, r] of [
        ["the reporter", byReporter],
        ["the host", byHost],
      ] as const) {
        const warnings = reportOf(r).findings.filter(
          (f) => f.check_id === "runtime.warnings",
        );
        assert.deepEqual(
          warnings.map((f) => f.rule_id),
          ["process-did-not-exit"],
          `stopped by ${who}: ${r.stderr}`,
        );
        assert.match(warnings[0]?.message ?? "", /Open at the end: Timeout\./);
      }
      // The messages say who ended the process.
      const message = (r: StandInRun): string =>
        reportOf(r).findings.find((f) => f.rule_id === "process-did-not-exit")
          ?.message ?? "";
      assert.match(message(byReporter), /the reporter ended the process/);
      assert.match(message(byHost), /the tool stopped the container/);
    },
  );

  test(
    "an exit code above 128 after the end event is Mocha's own count of failed tests, so its coverage stays",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(t, [
        { match: { cmd: "mocha.js --reporter" }, exit: 130 },
        ...eventsAnswer(eventFile({ ev: "end" })),
        ...coverageAnswers,
      ]);

      const coverage = reportOf(r).checks.find(
        (c) => c.check_id === "tests.coverage",
      );
      assert.equal(coverage?.status, "completed", r.stderr);
      assert.equal(coverage.reason_code, null);
    },
  );

  test(
    "a test process that the kernel killed for its memory has no coverage numbers",
    { timeout: testTimeout },
    async (t) => {
      const r = await run(t, [
        { match: { cmd: "mocha.js --reporter" }, exit: 137, oomKilled: true },
        ...eventsAnswer(eventFile({ ev: "end" })),
        ...coverageAnswers,
      ]);

      const coverage = reportOf(r).checks.find(
        (c) => c.check_id === "tests.coverage",
      );
      assert.equal(coverage?.status, "partial", r.stderr);
      assert.equal(coverage.reason_code, "coverage_not_written");
    },
  );
});
