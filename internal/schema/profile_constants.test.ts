import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { marshal } from "../gocompat/json.ts";
import { goldenScored } from "../resultset/helpers.testutil.ts";
import { ReportShape } from "../resultset/types.ts";
import { validate } from "./schema.ts";

// Spec 20, finding S11: benchmark.profile_constants is part of schema 0.10.0.
// A Report in Benchmark mode has it, with every constant; a test mode Report
// has none.

interface Doc {
  benchmark: Record<string, unknown> & {
    profile_constants: Record<string, unknown> & {
      areas: Record<string, unknown>[];
      severity_weights: Record<string, unknown>;
      manifest_scores: Record<string, unknown>;
    };
  };
}

function problemsOf(change: (d: Doc) => void): string[] {
  const doc = JSON.parse(
    marshal(goldenScored("benchmark-pass"), ReportShape),
  ) as Doc;
  change(doc);
  return validate(Buffer.from(JSON.stringify(doc)));
}

function hasProblemAt(problems: string[], pointer: string): void {
  assert.ok(
    problems.some((p) => p.startsWith(`${pointer}: `)),
    problems.join("\n"),
  );
}

describe("benchmark.profile_constants in the schema", () => {
  test("the golden Report with its constants is valid", () => {
    assert.deepEqual(
      problemsOf(() => undefined),
      [],
    );
  });

  test("a Benchmark section without the constants is rejected", () => {
    const problems = problemsOf((d) => {
      delete (d.benchmark as Record<string, unknown>).profile_constants;
    });
    assert.ok(
      problems.some((p) => p.includes("profile_constants")),
      problems.join("\n"),
    );
  });

  test("a constant that is missing is rejected with its pointer", () => {
    const problems = problemsOf((d) => {
      delete d.benchmark.profile_constants.severity_weights.low;
    });
    hasProblemAt(problems, "/benchmark/profile_constants/severity_weights");
  });

  test("an area that is not one of the four, and an empty label, are rejected", () => {
    const problems = problemsOf((d) => {
      const first = d.benchmark.profile_constants.areas[0];
      assert.ok(first);
      first.id = "speed";
      first.label = "";
    });
    hasProblemAt(problems, "/benchmark/profile_constants/areas/0/id");
    hasProblemAt(problems, "/benchmark/profile_constants/areas/0/label");
  });

  test("a weight below 0 and a Manifest score above 100 are rejected", () => {
    const problems = problemsOf((d) => {
      d.benchmark.profile_constants.severity_weights.high = -1;
      d.benchmark.profile_constants.manifest_scores.clean = 101;
    });
    hasProblemAt(problems, "/benchmark/profile_constants/severity_weights/high");
    hasProblemAt(problems, "/benchmark/profile_constants/manifest_scores/clean");
  });

  test("a word that is no severity for the unknown severity is rejected", () => {
    const problems = problemsOf((d) => {
      d.benchmark.profile_constants.unknown_severity_counts_as = "medium";
    });
    hasProblemAt(
      problems,
      "/benchmark/profile_constants/unknown_severity_counts_as",
    );
  });
});
