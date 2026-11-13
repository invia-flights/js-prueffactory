// Seam A with the stand-in docker: leaving a Check of Code correctness out of
// a Run never raises the Benchmark score (spec 20, S1). A clean project has a
// single score with the full Selection; with the Check excluded there is no
// score at all, and the exit code stays that of the full Run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

interface Section {
  status: string;
  score: number | null;
  verdict: string;
  range: { low: number; high: number };
  areas: {
    id: string;
    fully_measured: boolean;
    parts: { id: string; state: string; reason: string | null }[];
  }[];
}

function benchmarkOf(r: StandInRun): Section {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { benchmark: Section };
  return doc.benchmark;
}

test(
  "benchmark --exclude lint.correctness on a clean project has no score, Verdict incomplete and the exit code of the full Run",
  { timeout: 300_000 },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");

    const full = await standInRun(t, ["benchmark", original]);
    const fullBenchmark = benchmarkOf(full);
    assert.equal(full.code, 0, full.stderr);
    assert.equal(fullBenchmark.status, "computed");
    assert.equal(fullBenchmark.verdict, "pass");
    assert.notEqual(fullBenchmark.score, null);
    assert.deepEqual(
      [fullBenchmark.range.low, fullBenchmark.range.high],
      [fullBenchmark.score, fullBenchmark.score],
    );

    const left = await standInRun(t, [
      "benchmark",
      original,
      "--exclude",
      "lint.correctness",
    ]);
    const b = benchmarkOf(left);
    assert.deepEqual(check(left.reportDir), []);
    assert.equal(b.status, "incomplete");
    assert.equal(b.score, null);
    assert.equal(b.verdict, "incomplete");
    assert.equal(left.code, full.code, left.stderr);
    assert.ok(
      fullBenchmark.score !== null &&
        b.range.low <= fullBenchmark.score &&
        fullBenchmark.score <= b.range.high,
      `the range ${JSON.stringify(b.range)} lacks the full score ${String(fullBenchmark.score)}`,
    );
    const code = b.areas.find((a) => a.id === "code_correctness");
    assert.ok(code);
    assert.equal(code.fully_measured, false);
    assert.deepEqual(
      code.parts
        .filter((p) => p.state === "unknown")
        .map((p) => [p.id, p.reason]),
      [["correctness_lint", "deselected"]],
    );
    const md = readFileSync(join(left.reportDir, "report.md"), "utf8");
    assert.ok(
      md.includes("- Code correctness, Correctness lint: `deselected`"),
      md,
    );
  },
);
