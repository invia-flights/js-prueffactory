// Seam B without Docker (spec 19, ticket 27, finding P16): a hand-built result
// set whose only Finding of artifacts.structured is `templated-yaml` has no
// Gate from that Check and the exit code of a Run without Gates, while a
// Finding of `invalid-yaml` with its Gate fails the Run.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ExitGate, ExitOK } from "../resultset/exitcode.ts";
import {
  atPath,
  scoredProject,
} from "../resultset/resultsettest/scored.testutil.ts";
import {
  ConfidenceSuspected,
  OutcomeObservationsOnly,
  OutcomeFailed,
} from "../resultset/types.ts";
import { score } from "./benchmark.testutil.ts";

test("a templated-yaml warning is no Gate and leaves the exit code at 0", () => {
  const p = scoredProject();
  p.add(
    "artifacts.structured",
    "templated-yaml",
    false,
    atPath("deploy/app.yaml"),
    (f) => {
      f.confidence = ConfidenceSuspected;
    },
  );
  const s = score(p);

  const e = p.execution("artifacts.structured");
  assert.equal(e.gate, 0);
  assert.equal(e.outcome, OutcomeObservationsOnly);
  assert.equal(s.summary.gates, 0);
  assert.equal(s.run.exit_code, ExitOK);
});

test("an invalid-yaml error with its Gate fails the Run", () => {
  const p = scoredProject();
  p.add(
    "artifacts.structured",
    "invalid-yaml",
    true,
    atPath("deploy/app.yaml"),
  );
  const s = score(p);

  assert.equal(p.execution("artifacts.structured").outcome, OutcomeFailed);
  assert.equal(s.summary.gates, 1);
  assert.equal(s.run.exit_code, ExitGate);
});
