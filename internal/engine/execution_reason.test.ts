import assert from "node:assert/strict";
import { test } from "node:test";

import { reasonCodeMeanings } from "../resultset/reason_codes.ts";
import { StatusPartial, StatusToolError } from "../resultset/types.ts";
import {
  entry,
  executeOne,
  fakeCheck,
  planned,
  runState,
} from "./engine.testutil.ts";

// Spec 22, ticket 03 (finding M5): an execution that did not complete has a
// reason code and a reason, or the Report is invalid. A Check that gives a code
// and no text (the Check's own words are optional) gets the sentence of the
// code from the list of reason codes, so the Run does not end as an invalid
// Report for a missing sentence.

test("a Check that ends partial with a reason code and no reason gets the sentence of its code", async (t) => {
  const r = runState(t);
  const res = await executeOne(
    r,
    planned({
      key: "x1",
      entry: entry("tests.existing"),
      check: fakeCheck({ status: StatusPartial, reasonCode: "out_of_memory" }),
    }),
  );

  assert.equal(res.exec.reason_code, "out_of_memory");
  assert.equal(res.exec.reason, reasonCodeMeanings.out_of_memory);
});

test("a reason the Check wrote stays as it is", async (t) => {
  const r = runState(t);
  const res = await executeOne(
    r,
    planned({
      key: "x1",
      entry: entry("tests.existing"),
      check: fakeCheck({
        status: StatusToolError,
        reasonCode: "npm_failed",
        reason: "npm ci exited with 1",
      }),
    }),
  );

  assert.equal(res.exec.reason, "npm ci exited with 1");
});
