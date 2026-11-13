import assert from "node:assert/strict";
import { test } from "node:test";

import { ExitGate, exitCode } from "../resultset/exitcode.ts";
import { scoredProject } from "../resultset/resultsettest/scored.testutil.ts";
import { PartUnknown, StatusPartial } from "../resultset/types.ts";
import { part, score, wantNull } from "./benchmark.testutil.ts";

// Seam B (spec 17, ticket 01): a Suite whose process failed while the events
// hold no failure is `partial` with test_results_incomplete. The Benchmark
// has no Pass rate for it, and the Gate that comes with it maps the Run to
// the exit code 1.

test("a Suite with test_results_incomplete has no Pass rate and the exit code 1 through its Gate", () => {
  const p = scoredProject();
  p.status("tests.existing", StatusPartial, "test_results_incomplete");
  p.add("tests.existing", "test-failures-not-recorded", true);
  const s = score(p);

  const got = part(s.benchmark, "pass_rate");
  assert.equal(got.state, PartUnknown);
  assert.equal(got.reason, "partial: test_results_incomplete");
  wantNull("Pass rate score", got.score);
  wantNull("Pass rate raw value", got.raw_value);
  const e = s.checks.find((x) => x.check_id === "tests.existing");
  assert.equal(e?.gate, 1);
  assert.equal(exitCode(s), ExitGate);
});
