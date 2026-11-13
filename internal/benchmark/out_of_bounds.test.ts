import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type Project,
  scoredProject,
} from "../resultset/resultsettest/scored.testutil.ts";
import { type Set } from "../resultset/types.ts";
import { validate } from "../resultset/validate.ts";
import { at } from "../resultset/helpers.testutil.ts";
import { fileCount, part, score } from "./benchmark.testutil.ts";
import { apply } from "./score.ts";

// Spec 20 (score cannot be moved), ticket 10, story 31: a value out of bounds
// is a defect in a Check. The validator rejects the Report and names the field
// by its JSON Pointer, so the Run ends with an internal error (exit code 3,
// see the writer test) and not with an odd score. The scorer does not clamp.

/** withTypeCoverage adds types.strictness with a Type coverage Metric. */
function withTypeCoverage(percent: number): Project {
  const p = scoredProject();
  p.addExecution("types.strictness", "C-0002");
  p.metric("types.strictness", "type_coverage_percent", percent, "percent");
  p.metric("types.strictness", "type_coverage_identifiers", 100, "identifiers");
  p.metric("types.strictness", "strict_gap_errors", 0, "errors");
  return p;
}

/** problemsAt returns the problems whose message starts with the pointer. */
function problemsAt(s: Set, pointer: string): string[] {
  return validate(s).filter((m) => m.startsWith(pointer + ":"));
}

function metricIndex(s: Set, name: string): number {
  const i = s.metrics.findIndex((m) => m.name === name);
  assert.ok(i >= 0, `no metric ${name}`);
  return i;
}

// The three audit scenarios: they pass the scorer and the validator today.
test("a pass rate of 250 is rejected and the file is named", () => {
  const p = scoredProject();
  p.testFiles(fileCount("test/a.test.js", 4, 10, 0));
  const s = p.done();
  apply(s);
  assert.equal(
    part(s.benchmark, "pass_rate").score,
    250,
    "the scorer does not clamp",
  );
  const want = [
    "/inventory/test_files/0/passed: test file test/a.test.js has 10 passed tests but found 4",
  ];
  assert.deepEqual(problemsAt(s, "/inventory/test_files/0/passed"), want);
  const { a, p: i } = location(s, "pass_rate");
  const ptr = `/benchmark/areas/${String(a)}/parts/${String(i)}/score`;
  assert.deepEqual(problemsAt(s, ptr), [
    `${ptr}: part pass_rate has the score 250, outside 0 to 100`,
  ]);
});

test("a Type coverage Metric of 120 scores 120 and is rejected with its pointer", () => {
  const s = withTypeCoverage(120).done();
  apply(s);
  assert.equal(part(s.benchmark, "type_coverage").score, 120);
  const i = metricIndex(s, "type_coverage_percent");
  assert.deepEqual(problemsAt(s, `/metrics/${String(i)}/value`), [
    `/metrics/${String(i)}/value: metric type_coverage_percent of types.strictness is 120, outside 0 to 100`,
  ]);
});

test("a NaN Metric is rejected with its pointer", () => {
  const s = withTypeCoverage(50).done();
  apply(s);
  const i = metricIndex(s, "strict_gap_errors");
  at(s.metrics, i).value = Number.NaN;
  assert.deepEqual(problemsAt(s, `/metrics/${String(i)}/value`), [
    `/metrics/${String(i)}/value: metric strict_gap_errors of types.strictness is NaN, not a finite number`,
  ]);
});

// One case per rule.

test("an infinite Metric is not finite", () => {
  const s = withTypeCoverage(50);
  const done = s.done();
  apply(done);
  const i = metricIndex(done, "type_coverage_identifiers");
  at(done.metrics, i).value = Number.POSITIVE_INFINITY;
  assert.deepEqual(problemsAt(done, `/metrics/${String(i)}/value`), [
    `/metrics/${String(i)}/value: metric type_coverage_identifiers of types.strictness is +Inf, not a finite number`,
  ]);
});

test("passed above found in the Inventory's test files", () => {
  const p = scoredProject();
  p.testFiles(
    fileCount("test/a.test.js", 4, 4, 0),
    fileCount("test/b.test.js", 2, 3, 0),
  );
  const s = p.done();
  apply(s);
  assert.deepEqual(problemsAt(s, "/inventory/test_files/1/passed"), [
    "/inventory/test_files/1/passed: test file test/b.test.js has 3 passed tests but found 2",
  ]);
  assert.deepEqual(problemsAt(s, "/inventory/test_files/0/passed"), []);
});

test("a Type coverage Metric below 0 is rejected", () => {
  const s = withTypeCoverage(50).done();
  apply(s);
  const i = metricIndex(s, "type_coverage_percent");
  at(s.metrics, i).value = -0.5;
  assert.deepEqual(problemsAt(s, `/metrics/${String(i)}/value`), [
    `/metrics/${String(i)}/value: metric type_coverage_percent of types.strictness is -0.5, outside 0 to 100`,
  ]);
});

test("a Type coverage Metric of 0 and of 100 are accepted", () => {
  for (const v of [0, 100]) {
    const s = withTypeCoverage(v).done();
    apply(s);
    assert.deepEqual(validate(s), [], `type coverage ${String(v)}`);
  }
});

/** location finds the area and part indexes of a part ID. */
function location(s: Set, id: string): { a: number; p: number } {
  for (const [a, area] of s.benchmark.areas.entries()) {
    const p = area.parts.findIndex((x) => x.id === id);
    if (p >= 0) {
      return { a, p };
    }
  }
  assert.fail(`no part ${id}`);
}

test("a part score outside 0 to 100", () => {
  const s = score(scoredProject());
  const { a, p } = location(s, "pass_rate");
  const target = at(at(s.benchmark.areas, a).parts, p);
  const ptr = `/benchmark/areas/${String(a)}/parts/${String(p)}/score`;
  target.score = 100.5;
  assert.deepEqual(problemsAt(s, ptr), [
    `${ptr}: part pass_rate has the score 100.5, outside 0 to 100`,
  ]);
  target.score = -1;
  assert.deepEqual(problemsAt(s, ptr), [
    `${ptr}: part pass_rate has the score -1, outside 0 to 100`,
  ]);
  target.score = Number.NaN;
  assert.deepEqual(problemsAt(s, ptr), [
    `${ptr}: part pass_rate has the score NaN, outside 0 to 100`,
  ]);
});

test("an area score outside 0 to 100", () => {
  const s = score(scoredProject());
  const { a } = location(s, "pass_rate");
  const ptr = `/benchmark/areas/${String(a)}/score`;
  at(s.benchmark.areas, a).score = 150;
  assert.deepEqual(problemsAt(s, ptr), [
    `${ptr}: area ${at(s.benchmark.areas, a).id} has the score 150, outside 0 to 100`,
  ]);
});

test("a negative raw value of a part", () => {
  const s = score(scoredProject());
  const { a, p } = location(s, "pass_rate");
  const target = at(at(s.benchmark.areas, a).parts, p);
  const ptr = `/benchmark/areas/${String(a)}/parts/${String(p)}/raw_value`;
  target.raw_value = -3;
  assert.deepEqual(problemsAt(s, ptr), [
    `${ptr}: part pass_rate has the raw value -3, which is negative or not a finite number`,
  ]);
});

test("a valid scored set has none of these problems", () => {
  assert.deepEqual(validate(score(scoredProject())), []);
});
