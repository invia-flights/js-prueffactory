import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { scoredProject } from "../resultset/resultsettest/scored.testutil.ts";
import { validate } from "../resultset/validate.ts";
import { score } from "./benchmark.testutil.ts";
import { areaOrder, benchmarkV2Profile, parts } from "./profile.ts";
import { computeWith } from "./score.ts";

// Spec 20, finding S11: the README says the Report shows every raw value,
// constant and contribution. Every number the scorer uses is in the Benchmark
// section, so a reader can recompute each part by hand.

function constants() {
  const c = score(scoredProject()).benchmark.profile_constants;
  assert.ok(c !== null, "the Benchmark section has no profile_constants");
  return c;
}

describe("the Benchmark section of a Report holds the constants of the profile", () => {
  test("the severity weights of the Vulnerabilities part", () => {
    assert.deepEqual(constants().severity_weights, {
      critical: 10,
      high: 5,
      moderate: 2,
      low: 0.5,
    });
  });

  test("the scope weights and what an unknown severity or scope counts as", () => {
    const c = constants();
    assert.deepEqual(c.scope_weights, { prod: 1, dev: 0.25 });
    assert.equal(c.unknown_severity_counts_as, "moderate");
    assert.equal(c.unknown_scope_counts_as, "prod");
  });

  test("the Manifest values", () => {
    assert.deepEqual(constants().manifest_scores, {
      broken: 0,
      missing_lockfile: 50,
      clean: 100,
    });
  });

  test("the areas with label, weight and whether a single score requires them", () => {
    assert.deepEqual(constants().areas, [
      { id: "tests", label: "Tests", weight: 40, required: true },
      { id: "validity", label: "Validity", weight: 20, required: true },
      { id: "security", label: "Security", weight: 25, required: true },
      {
        id: "code_correctness",
        label: "Code correctness",
        weight: 15,
        required: true,
      },
    ]);
  });

  test("the damping rule and the part score rule, in words", () => {
    const c = constants();
    assert.equal(
      c.damping_rule,
      "n_eff = sum over the rules of (1 + log2(hits of the rule))",
    );
    assert.equal(c.part_score_rule, "score = 100 * 2^(-x / x50)");
  });

  test("they are the values of the exported profile", () => {
    const c = constants();
    assert.deepEqual(
      c.areas.map((a) => a.weight),
      Object.values(benchmarkV2Profile.weights),
    );
  });
});

// Spec 20, finding S14: report.md takes the area names from the profile, so a
// profile that names an area without a label would ship an empty table cell.
describe("every area of the profile has a label", () => {
  test("every area the parts belong to has a label, a weight and a place in the order", () => {
    const areasOfParts = [...new Set(parts.map((d) => d.area))].sort();
    assert.deepEqual([...areaOrder].sort(), areasOfParts);
    for (const id of areaOrder) {
      assert.ok(
        (benchmarkV2Profile.labels[id] ?? "") !== "",
        `area ${id} has no label`,
      );
      assert.ok(
        benchmarkV2Profile.weights[id] !== undefined,
        `area ${id} has no weight`,
      );
    }
    assert.deepEqual(
      Object.keys(benchmarkV2Profile.labels).sort(),
      [...areaOrder].sort(),
      "the labels name an area that no part belongs to",
    );
  });

  test("a profile that names an area without a label makes a Report the validator rejects", () => {
    const p = { ...benchmarkV2Profile, labels: { tests: "Tests" } };
    const s = scoredProject().done();
    s.benchmark = computeWith(s, p);
    s.profiles.benchmark_profile = p.id;
    assert.deepEqual(validate(s), [
      "profile constants name the area validity without a label",
      "profile constants name the area security without a label",
      "profile constants name the area code_correctness without a label",
    ]);
  });
});
