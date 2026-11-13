import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  type Project,
  scoredProject,
} from "../resultset/resultsettest/scored.testutil.ts";
import {
  BenchmarkComputed,
  BenchmarkIncomplete,
  StatusBlocked,
  StatusInfrastructureError,
  StatusPartial,
  StatusTimedOut,
  StatusToolError,
  StatusUnsupported,
  VerdictIncomplete,
  VerdictPass,
} from "../resultset/types.ts";
import { area, score, wantNull, wantScore } from "./benchmark.testutil.ts";

// Spec 20, finding S1: a single score needs Tests, Validity, Security and
// Code correctness fully measured. Leaving a Check of Code correctness out,
// or a Check of it not completing, must never produce a higher number than
// the full Selection.

/**
 * thirtyHits is the clean project with 30 different lint.correctness hits.
 * A Check that did not run has no Findings, so a project that leaves
 * lint.correctness out has none: leftOut names it.
 */
function thirtyHits(leftOut = ""): Project {
  const p = scoredProject();
  if (leftOut === "lint.correctness") {
    return p;
  }
  for (let i = 1; i <= 30; i++) {
    p.add("lint.correctness", `no-rule-${String(i)}`, false);
  }
  return p;
}

describe("the single score and Code correctness", () => {
  test("the full Selection scores 86.9, equal to both ends of its range", () => {
    const b = score(thirtyHits()).benchmark;
    wantScore("score", b.score, 86.9);
    wantScore("range low", b.range?.low, 86.9);
    wantScore("range high", b.range?.high, 86.9);
    assert.equal(b.status, BenchmarkComputed);
    assert.equal(b.verdict, VerdictPass);
  });

  const deselected: [name: string, low: number, high: number][] = [
    ["deps.engines", 85, 86.9],
    ["lint.correctness", 85, 100],
  ];
  for (const [check, low, high] of deselected) {
    test(`--exclude ${check} gives no score and a range around 86.9`, () => {
      const p = thirtyHits(check);
      p.deselect(check);
      const b = score(p).benchmark;
      wantNull("score", b.score);
      assert.equal(b.status, BenchmarkIncomplete);
      assert.equal(b.verdict, VerdictIncomplete);
      wantScore("range low", b.range?.low, low);
      wantScore("range high", b.range?.high, high);
      assert.ok(
        b.range !== null && b.range.low <= 86.9 && 86.9 <= b.range.high,
        "the range holds the score of the full Selection",
      );
    });
  }

  const codeChecks = [
    "lint.correctness",
    "deps.engines",
    "quality.suppressions",
    "runtime.unhandled-rejections",
  ];
  const endings: [string, (p: Project, check: string) => void][] = [
    [
      "timed_out",
      (p, c) => {
        p.status(c, StatusTimedOut, "timed_out");
      },
    ],
    [
      "partial",
      (p, c) => {
        p.status(c, StatusPartial, "files_not_parsed");
      },
    ],
    [
      "blocked",
      (p, c) => {
        p.status(c, StatusBlocked, "install_failed");
      },
    ],
    [
      "unsupported",
      (p, c) => {
        p.status(c, StatusUnsupported, "test_runner_not_implemented");
      },
    ],
    [
      "tool_error",
      (p, c) => {
        p.status(c, StatusToolError, "tool_output_unreadable");
      },
    ],
    [
      "infrastructure_error",
      (p, c) => {
        p.status(c, StatusInfrastructureError, "registry_unreachable");
      },
    ],
    [
      "deselected",
      (p, c) => {
        p.deselect(c);
      },
    ],
    [
      "deselected by --fast",
      (p, c) => {
        p.deselectByFast(c);
      },
    ],
  ];
  for (const check of codeChecks) {
    for (const [ending, mutate] of endings) {
      test(`${check} ending ${ending} takes the single score away`, () => {
        const p = thirtyHits(check);
        mutate(p, check);
        const b = score(p).benchmark;
        wantNull("score", b.score);
        assert.equal(b.status, BenchmarkIncomplete);
        assert.equal(b.verdict, VerdictIncomplete);
        assert.ok(
          b.range !== null && b.range.low <= 86.9 && 86.9 <= b.range.high,
          `the range ${JSON.stringify(b.range)} lacks 86.9`,
        );
        assert.ok(!area(b, "code_correctness").fully_measured);
      });
    }
  }

  test("an area whose parts are all not applicable does not block a score", () => {
    const p = scoredProject();
    for (const check of codeChecks) {
      p.notApplicable(check);
    }
    const b = score(p).benchmark;
    assert.ok(!area(b, "code_correctness").exists);
    wantScore("score", b.score, 100);
    wantScore("range low", b.range?.low, 100);
    wantScore("range high", b.range?.high, 100);
    assert.equal(b.verdict, VerdictPass);
  });
});

// Spec 20, ticket 11 (finding M2): a Check that cut its Findings says so in a
// Limitation and in report_completeness; the Benchmark section is the same
// as without the Limitation, because no part reads it.
test("the Limitation findings_cut leaves the Benchmark section as it was", () => {
  const without = score(thirtyHits());
  const p = thirtyHits();
  p.set.limitations.push({
    reason_code: "findings_cut",
    message: "The Report keeps the first 10 hits; 20 more were found.",
    check_id: "lint.correctness",
    path: null,
  });
  const cut = score(p);
  assert.deepEqual(cut.benchmark, without.benchmark);
  assert.deepEqual(cut.summary, without.summary);
});
