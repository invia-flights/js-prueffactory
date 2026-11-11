import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { finalize } from "./finalize.ts";
import { goldenSets } from "./helpers.testutil.ts";
import { engineStateProblems } from "./resultsettest/engine_states.testutil.ts";
import { minimal } from "./resultsettest/sample.testutil.ts";
import {
  NotApplicable,
  RunCompleted,
  StatusCancelled,
  StatusNotStarted,
  StatusPartial,
  StatusToolError,
} from "./types.ts";

// The result sets behind the golden Reports hold only states the engine can
// write (schedule.ts and execution.ts), so that the renderers are tested on
// the shapes a real Run produces.
describe("the golden result sets hold only states the engine writes", () => {
  for (const [name, set] of Object.entries(goldenSets())) {
    test(name, () => {
      assert.deepEqual(engineStateProblems(set), []);
    });
  }
});

function firstExecution() {
  const s = minimal();
  const e = s.checks[0];
  assert.ok(e);
  return { s, e };
}

describe("the rules refuse a state the engine never writes", () => {
  test("a Check that is not applicable without a reason", () => {
    const { s, e } = firstExecution();
    e.applicability = NotApplicable;
    e.status = StatusNotStarted;
    assert.match(engineStateProblems(s).join("\n"), /not applicable/);
    e.reason_code = "not_applicable";
    e.reason = "the project has no Dockerfile";
    assert.deepEqual(engineStateProblems(s), []);
  });

  test("a deselected Check without a reason", () => {
    const { s, e } = firstExecution();
    e.selected = false;
    e.status = StatusNotStarted;
    s.selection.deselected_checks = [e.check_id];
    s.selection.effective_checks = [];
    assert.match(engineStateProblems(s).join("\n"), /deselected/);
    e.reason_code = "deselected";
    e.reason = "left out by --only or --exclude";
    assert.deepEqual(engineStateProblems(s), []);
  });

  test("a Check deselected by --fast in a Run that says it was not --fast", () => {
    const { s, e } = firstExecution();
    e.selected = false;
    e.status = StatusNotStarted;
    e.reason_code = "deselected_by_fast";
    e.reason = "skipped by --fast";
    s.selection.deselected_checks = [e.check_id];
    assert.match(engineStateProblems(s).join("\n"), /selection\.fast/);
    s.selection.fast = true;
    assert.deepEqual(engineStateProblems(s), []);
  });

  test("a cancelled Check in a Run that completed", () => {
    const { s, e } = firstExecution();
    e.status = StatusCancelled;
    e.reason_code = "cancelled";
    e.reason = "the Run was cancelled before this Check started";
    s.run.status = RunCompleted;
    assert.match(engineStateProblems(s).join("\n"), /run\.status/);
  });

  test("a partial Check that says nothing about what it missed", () => {
    const { s, e } = firstExecution();
    e.status = StatusPartial;
    e.reason_code = "files_not_parsed";
    finalize(s);
    assert.match(engineStateProblems(s).join("\n"), /partial/);
  });

  test("a Check that did not complete without a reason code", () => {
    const { s, e } = firstExecution();
    e.status = StatusToolError;
    assert.match(engineStateProblems(s).join("\n"), /reason_code/);
  });
});
