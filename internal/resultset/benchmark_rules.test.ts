import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { ProfileID } from "../benchmark/profile.ts";
import { at, goldenScored, goOracle } from "./helpers.testutil.ts";
import { minimal } from "./resultsettest/sample.testutil.ts";
import { scoredProject } from "./resultsettest/scored.testutil.ts";
import {
  BenchmarkIncomplete,
  BenchmarkNotRequested,
  type Set,
} from "./types.ts";
import { validate } from "./validate.ts";

// The Go tests score the scored project with benchmark.Apply. The baselines
// are the golden benchmark-pass set (no Gate) and benchmark-fail set (one
// Gate), scored the same way; the oracle recorded the Go messages from the
// same baselines.

test("a scored set is valid", () => {
  assert.deepEqual(validate(goldenScored("benchmark-pass")), [], "pass");
  assert.deepEqual(
    validate(goldenScored("benchmark-fail")),
    [],
    "fail, with a Gate",
  );
});

type Baseline = "benchmark-pass" | "benchmark-fail";
const fired: Baseline = "benchmark-fail";
const clean: Baseline = "benchmark-pass";

const mutations: Record<
  string,
  [baseline: Baseline, mutate: (s: Set) => void, want: string]
> = {
  "pass although a Gate fired": [
    fired,
    (s) => {
      s.benchmark.verdict = "pass";
    },
    "disagrees with",
  ],
  "fail without a Gate": [
    clean,
    (s) => {
      s.benchmark.verdict = "fail";
    },
    "disagrees with",
  ],
  "incomplete with a score": [
    clean,
    (s) => {
      s.benchmark.verdict = "incomplete";
    },
    "incomplete verdict",
  ],
  "pass without a score": [
    clean,
    (s) => {
      s.benchmark.score = null;
      s.benchmark.status = BenchmarkIncomplete;
    },
    "pass without a score",
  ],
  "computed without a score": [
    clean,
    (s) => {
      s.benchmark.score = null;
      s.benchmark.verdict = "incomplete";
    },
    "computed but has no score",
  ],
  "incomplete status with a score": [
    clean,
    (s) => {
      s.benchmark.status = BenchmarkIncomplete;
    },
    "incomplete but has a score",
  ],
  "score over 100": [
    clean,
    (s) => {
      s.benchmark.score = 101;
    },
    "outside 0 to 100",
  ],
  "score with a fraction below 0": [
    clean,
    (s) => {
      s.benchmark.score = -0.25;
    },
    "not to the score -0.2",
  ],
  "range upside down": [
    clean,
    (s) => {
      s.benchmark.range = { low: 80.25, high: 20 };
    },
    "range",
  ],
  "range in exponent form": [
    clean,
    (s) => {
      s.benchmark.range = { low: 1e-7, high: 1234567 };
    },
    "1e-07 to 1.234567e+06",
  ],
  "no range": [
    clean,
    (s) => {
      s.benchmark.range = null;
    },
    "range",
  ],
  "no verdict": [
    clean,
    (s) => {
      s.benchmark.verdict = null;
    },
    "no verdict",
  ],
  "no profile ID": [
    clean,
    (s) => {
      s.benchmark.profile_id = null;
    },
    "no profile ID",
  ],
  "profile differs from profiles.benchmark_profile": [
    clean,
    (s) => {
      s.profiles.benchmark_profile = "other";
    },
    "profile",
  ],
  "gate list misses a Gate": [
    fired,
    (s) => {
      s.benchmark.gate_finding_ids = [];
    },
    "Gate",
  ],
  "gate list holds a Finding that is no Gate": [
    fired,
    (s) => {
      s.benchmark.gate_finding_ids.push("F-0099");
    },
    "Gate",
  ],
  "no areas": [
    clean,
    (s) => {
      s.benchmark.areas = [];
    },
    "areas",
  ],
  "no fingerprint": [
    clean,
    (s) => {
      s.benchmark.fingerprint = null;
    },
    "fingerprint",
  ],
  "contributions do not add up to the score": [
    clean,
    (s) => {
      at(s.benchmark.areas, 0).contribution = 1;
    },
    "contribution",
  ],
  "contribution without a score": [
    clean,
    (s) => {
      s.benchmark.score = null;
      s.benchmark.status = BenchmarkIncomplete;
      s.benchmark.verdict = "incomplete";
    },
    "has a contribution but there is no score",
  ],
  "summary gates differ": [
    fired,
    (s) => {
      s.summary.gates = 3;
    },
    "summary counts 3 Gates",
  ],
  "benchmark section in a test mode Report": [
    clean,
    (s) => {
      s.run.command = "test";
    },
    "test mode",
  ],
};

describe("the validator catches a score that disagrees with its Verdict, with the Go build's messages", () => {
  for (const [name, [baseline, mutate, want]] of Object.entries(mutations)) {
    test(name, () => {
      const s = goldenScored(baseline);
      assert.deepEqual(validate(s), [], "the baseline is not valid");
      mutate(s);
      const problems = validate(s);
      assert.notDeepEqual(
        problems,
        [],
        "the validator accepted the broken set",
      );
      assert.ok(
        problems.join("\n").includes(want),
        `problems ${JSON.stringify(problems)} lack ${want}`,
      );
      // The Go build had no rule that a score lies inside its range
      // (spec 20, S1). A mutation that moves the score or the range out of
      // line gets that message now; the rest of the messages are the Go
      // build's. The new rule has its own expectations below.
      assert.deepEqual(
        problems.filter((m) => !isRangeRuleMessage(m)),
        goOracle.validation[`scored: ${name}`]?.map(inThisProfile),
      );
    });
  }
});

function isRangeRuleMessage(message: string): boolean {
  return message.includes("is outside its range");
}

// Spec 20, S1 (stories 6 and 7): a score that exists equals both ends of its
// range, so it can never lie outside the range printed next to it. The check
// is on the values as the Report prints them, rounded to one decimal.
describe("the validator rejects a score outside its range", () => {
  test("a score below the range", () => {
    const s = goldenScored(clean);
    s.benchmark.score = 40;
    s.benchmark.range = { low: 60.2, high: 70 };
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), [
      "benchmark score 40.0 is outside its range 60.2 to 70.0",
    ]);
  });

  test("a score above the range", () => {
    const s = goldenScored(clean);
    s.benchmark.score = 99.9;
    s.benchmark.range = { low: 60, high: 99.8 };
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), [
      "benchmark score 99.9 is outside its range 60.0 to 99.8",
    ]);
  });

  test("a score on either end of its range is accepted, whatever the digits behind the decimal", () => {
    const s = goldenScored(clean);
    s.benchmark.range = { low: 100, high: 100 };
    s.benchmark.score = 100.04;
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), []);
    s.benchmark.score = 99.96;
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), []);
  });

  test("a Report without a score has no score to compare", () => {
    const s = goldenScored(clean);
    s.benchmark.score = null;
    s.benchmark.status = BenchmarkIncomplete;
    s.benchmark.verdict = "incomplete";
    for (const a of s.benchmark.areas) {
      a.contribution = null;
    }
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), []);
  });

  test("the score of an area below the range of the area", () => {
    const s = goldenScored(clean);
    const a = at(s.benchmark.areas, 0);
    a.score = 50;
    a.range = { low: 80.5, high: 90 };
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), [
      `benchmark area ${a.id} score 50.0 is outside its range 80.5 to 90.0`,
    ]);
  });

  test("the score of an area above the range of the area", () => {
    const s = goldenScored(clean);
    const a = at(s.benchmark.areas, 1);
    a.score = 95;
    a.range = { low: 10, high: 94.9 };
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), [
      `benchmark area ${a.id} score 95.0 is outside its range 10.0 to 94.9`,
    ]);
  });

  test("an area without a score, or without a range, is not compared", () => {
    const s = goldenScored(clean);
    const a = at(s.benchmark.areas, 0);
    a.score = null;
    a.fully_measured = false;
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), []);
    a.score = 50;
    a.range = null;
    assert.deepEqual(validate(s).filter(isRangeRuleMessage), []);
  });
});

// The Go build recorded its only Benchmark profile ID in a few messages; the
// scored baselines of this build carry the ID of the profile of this build.
function inThisProfile(message: string): string {
  return message.replaceAll("benchmark-v1-uncalibrated", ProfileID);
}

test("a benchmark mode Report must carry a benchmark section", () => {
  const s = scoredProject().done();
  s.run.command = "benchmark";
  const problems = validate(s);
  assert.ok(
    problems.join("\n").includes("benchmark command"),
    JSON.stringify(problems),
  );
  assert.deepEqual(
    problems,
    goOracle.validation["benchmark command without a benchmark section"],
  );
});

test("a test mode Report keeps its section not_requested", () => {
  const s = minimal();
  assert.equal(s.run.command, "test");
  assert.equal(s.benchmark.status, BenchmarkNotRequested);
  assert.deepEqual(validate(s), [], "a test mode Report is valid");
  s.benchmark.areas = goldenScored("benchmark-pass").benchmark.areas;
  const problems = validate(s);
  assert.ok(
    problems.join("\n").includes("not_requested"),
    JSON.stringify(problems),
  );
  assert.deepEqual(
    problems,
    goOracle.validation["test mode Report with benchmark areas"],
  );
});
