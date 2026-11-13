import assert from "node:assert/strict";
import { test } from "node:test";

import { scoredProject } from "../resultset/resultsettest/scored.testutil.ts";
import { StatusTimedOut } from "../resultset/types.ts";
import {
  areaCode,
  areaSecurity,
  areaTests,
  areaValidity,
  benchmarkV2Profile,
} from "./profile.ts";
import { computeWith } from "./score.ts";

// Spec 20, finding S1: the profile holds no threshold for the share of fully
// measured weight any more (the Go build's 80 percent rule). The four core
// areas are the required areas.
test("the profile requires the four core areas", () => {
  assert.deepEqual(
    [...benchmarkV2Profile.required].sort(),
    [areaTests, areaValidity, areaSecurity, areaCode].sort(),
  );
  assert.ok(
    !Object.keys(benchmarkV2Profile).some((k) => /percent|threshold/i.test(k)),
    `the profile holds a threshold: ${Object.keys(benchmarkV2Profile).join(", ")}`,
  );
});

// Go: TestAnAreaOfTheProfilesRequiredListBlocksTheSingleScoreWhenNotFullyMeasured.
test("an area of the profile's required list blocks the single score when not fully measured", () => {
  const p = scoredProject();
  p.status("lint.correctness", StatusTimedOut, "timed_out");
  const b = computeWith(p.done(), {
    ...benchmarkV2Profile,
    required: [areaCode],
  });
  assert.equal(b.score, null);
});
