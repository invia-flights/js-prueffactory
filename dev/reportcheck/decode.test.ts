import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseRFC3339 } from "../../internal/gocompat/time.ts";
import { floatPaths } from "../../internal/schema/float_fields.ts";
import { readSchema } from "../../internal/schema/schema_paths.ts";
import { decodeSet } from "./decode.ts";
import { oracle } from "./oracle.testutil.ts";

// What json.Unmarshal of Go 1.27 says about a time.Time (generator:
// testdata/go-oracle.go.txt): time.Parse with the RFC 3339 layout, which is
// more lenient than RFC 3339 itself.
describe("times are read as Go reads a time.Time", () => {
  for (const c of oracle.times) {
    test(JSON.stringify(c.in), () => {
      let got: Date | undefined;
      let err = "";
      try {
        got = parseRFC3339(c.in);
      } catch (e) {
        err = (e as Error).message;
      }
      assert.equal(err, c.err);
      if (c.err === "") {
        assert.equal(got?.getTime(), c.unixMilli);
      }
    });
  }
});

// The number fields that may have a fraction come from report.schema.json, not
// from a list of the tool: the schema says "number" there and "integer"
// everywhere else.
describe("the float fields come from the schema", () => {
  const goldenReport = fileURLToPath(
    new URL(
      "../../internal/writer/testdata/golden/benchmark-pass/report.json",
      import.meta.url,
    ),
  );

  interface CpusSchema {
    properties: {
      run: {
        properties: { docker: { properties: { cpus: { type: string } } } };
      };
    };
  }

  // withDockerCpus is the golden Report with the given value in run.docker.cpus.
  function withDockerCpus(value: number): Uint8Array {
    const doc = JSON.parse(readFileSync(goldenReport, "utf8")) as {
      run: { docker: { cpus: number } };
    };
    doc.run.docker.cpus = value;
    return Buffer.from(JSON.stringify(doc));
  }

  test("the fields of this build are the ones that were once listed by hand", () => {
    assert.deepEqual([...floatPaths()].sort(), [
      "benchmark.areas.contribution",
      "benchmark.areas.parts.n_eff",
      "benchmark.areas.parts.raw_value",
      "benchmark.areas.parts.score",
      "benchmark.areas.parts.x50",
      "benchmark.areas.range.high",
      "benchmark.areas.range.low",
      "benchmark.areas.score",
      "benchmark.profile_constants.manifest_scores.broken",
      "benchmark.profile_constants.manifest_scores.clean",
      "benchmark.profile_constants.manifest_scores.missing_lockfile",
      "benchmark.profile_constants.scope_weights.dev",
      "benchmark.profile_constants.scope_weights.prod",
      "benchmark.profile_constants.severity_weights.critical",
      "benchmark.profile_constants.severity_weights.high",
      "benchmark.profile_constants.severity_weights.low",
      "benchmark.profile_constants.severity_weights.moderate",
      "benchmark.range.high",
      "benchmark.range.low",
      "benchmark.score",
      "benchmark.side_indicators.value",
      "contexts.limits.cpus",
      "metrics.value",
      "summary.scope_completeness.ratio",
      "summary.standard_completeness.ratio",
    ]);
  });

  test("a value with a fraction in an integer field is refused", () => {
    assert.throws(
      () => decodeSet(withDockerCpus(2.5)),
      /cannot unmarshal number 2\.5 into Go struct field Set\.run\.docker\.cpus of type int/,
    );
  });

  test("a field that the schema turns into a number accepts a fraction, without another edit", () => {
    const schema = structuredClone(readSchema()) as unknown as CpusSchema;
    schema.properties.run.properties.docker.properties.cpus.type = "number";
    const copy = schema as unknown as Record<string, unknown>;
    assert.ok(floatPaths(copy).has("run.docker.cpus"));
    assert.equal(decodeSet(withDockerCpus(2.5), copy).run.docker.cpus, 2.5);
    // The same copy still decodes a whole number there, and the schema of
    // this build is not changed by the copy.
    assert.equal(decodeSet(withDockerCpus(4), copy).run.docker.cpus, 4);
    assert.ok(!floatPaths().has("run.docker.cpus"));
  });
});
