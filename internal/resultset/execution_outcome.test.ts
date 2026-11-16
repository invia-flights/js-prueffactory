import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { finalize } from "./finalize.ts";
import { at, handMade } from "./helpers.testutil.ts";
import {
  Applicable,
  BenchmarkNotRequested,
  FormatID,
  OutcomeObservationsOnly,
  OutcomePassed,
  OutcomeUnknown,
  RunCompleted,
  SchemaVersion,
  StatusCompleted,
} from "./types.ts";
import { validate } from "./validate.ts";
import {
  newBenchmark,
  newContext,
  newExecution,
  newMetric,
  newRun,
  newSet,
} from "./zero.ts";

// A prerequisite that ran without being selected reports no Findings, because
// the Report drops them. Its Outcome never reads as passed or as
// observations_only, whether or not it carries a reason code: it is unknown.
test("an unselected prerequisite has outcome unknown, with or without a reason code", () => {
  const s = newSet({
    format: FormatID,
    schema_version: SchemaVersion,
    run: newRun({ status: RunCompleted }),
    benchmark: newBenchmark({ status: BenchmarkNotRequested }),
    contexts: [
      newContext({ id: "C-0001", kind: "project", path: "." }),
      newContext({ id: "C-0002", kind: "package", path: "." }),
    ],
    checks: [
      newExecution({
        id: "x1",
        check_id: "package.install",
        family: "package",
        context_id: "C-0002",
        selected: false,
        applicability: Applicable,
        status: StatusCompleted,
        reason_code: "prerequisite_failed_project",
      }),
      newExecution({
        id: "x2",
        check_id: "package.manifest",
        family: "package",
        context_id: "C-0002",
        selected: false,
        applicability: Applicable,
        status: StatusCompleted,
      }),
    ],
  });
  s.selection.deselected_checks = ["package.install", "package.manifest"];

  finalize(s);

  for (const e of s.checks) {
    assert.equal(e.outcome, OutcomeUnknown, e.check_id);
  }
  assert.deepEqual(validate(s), []);
});

test("a completed execution with a Metric and no Finding has outcome passed", () => {
  const s = handMade();
  s.findings = [];
  const e = at(s.checks, 0);
  s.metrics.push(
    newMetric({
      id: "m1",
      check_id: e.check_id,
      context_id: e.context_id,
      name: "lines",
      unit: "count",
      value: 12,
    }),
  );
  finalize(s);
  for (const x of s.checks) {
    assert.equal(x.outcome, OutcomePassed, `${x.id} ${x.context_id}`);
  }
  assert.equal(s.metrics.length, 1);
  assert.deepEqual(validate(s), []);
});

test("a completed execution with a Finding and no Gate has outcome observations_only", () => {
  const s = handMade();
  for (const f of s.findings) {
    f.gate = false;
  }
  finalize(s);
  assert.equal(at(s.checks, 0).outcome, OutcomePassed);
  assert.equal(at(s.checks, 1).outcome, OutcomeObservationsOnly);
  assert.deepEqual(validate(s), []);
});

describe("validate rejects the old outcome values", () => {
  test("observations_only without a Finding", () => {
    const s = handMade();
    finalize(s);
    at(s.checks, 0).outcome = OutcomeObservationsOnly;
    assert.deepEqual(validate(s), [
      `execution ${at(s.checks, 0).id} has outcome observations_only without a Finding`,
    ]);
  });

  test("passed for an execution that was not selected", () => {
    const s = handMade();
    s.findings = [];
    // A prerequisite that ran, of another Check than the selected one.
    const prerequisite = at(s.checks, 1);
    prerequisite.selected = false;
    prerequisite.check_id = "package.install";
    prerequisite.family = "package";
    s.selection.deselected_checks = ["package.install"];
    finalize(s);
    assert.equal(at(s.checks, 0).outcome, OutcomeUnknown);
    at(s.checks, 0).outcome = OutcomePassed;
    assert.deepEqual(validate(s), [
      `execution ${at(s.checks, 0).id} has outcome passed but was not selected`,
    ]);
  });

  test("observations_only for an execution that was not selected", () => {
    const s = handMade();
    for (const f of s.findings) {
      f.gate = false;
    }
    finalize(s);
    at(s.checks, 1).outcome = OutcomeObservationsOnly;
    at(s.checks, 1).selected = false;
    assert.ok(
      validate(s).includes(
        `execution ${at(s.checks, 1).id} has outcome observations_only but was not selected`,
      ),
    );
  });
});

test("validate rejects a planned count that is no count", () => {
  for (const bad of [-1, 1.5, Number.NaN]) {
    const s = handMade();
    finalize(s);
    s.summary.planned_catalog_entries = bad;
    assert.deepEqual(validate(s), [
      `summary.planned_catalog_entries is ${String(bad)}, not a count of Catalog entries`,
    ]);
  }
});
