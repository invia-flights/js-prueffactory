import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { marshal } from "../gocompat/json.ts";
import { populated } from "../resultset/resultsettest/populated.testutil.ts";
import { ReportShape } from "../resultset/types.ts";
import { validate } from "./schema.ts";

// Spec 22, ticket 04 (finding M5): what the schema says about the paths and
// Evidence of a Finding, and that missing_artifacts is gone. The validator
// states the same rules (internal/resultset/validate_findings_rules.test.ts).

interface Doc {
  findings: {
    locations: { path: string }[];
    evidence: { origin: string }[];
  }[];
  report_completeness: Record<string, unknown>;
}

function doc(): Doc {
  return JSON.parse(marshal(populated(), ReportShape)) as Doc;
}

function problemsOf(d: Doc): string[] {
  return validate(Buffer.from(JSON.stringify(d), "utf8"));
}

test("the populated Report is valid, and has a location and an Evidence item", () => {
  const d = doc();
  assert.deepEqual(problemsOf(d), []);
  assert.ok(d.findings.some((f) => f.locations.length > 0));
  assert.ok(d.findings.some((f) => f.evidence.length > 0));
});

describe("the schema refuses a location path that is not a relative project path", () => {
  const bad: [string, string][] = [
    ["an empty path", ""],
    ["an absolute path", "/etc/passwd"],
    ["a path with a backslash", "src\\a.js"],
    ["a .. segment", "src/../../secret.js"],
    ["a path that is only ..", ".."],
    ["a path that starts with ../", "../outside.js"],
    ["a path that ends with /..", "src/.."],
  ];
  for (const [name, path] of bad) {
    test(name, () => {
      const d = doc();
      const f = d.findings.find((x) => x.locations.length > 0);
      assert.ok(f);
      assert.ok(f.locations[0]);
      f.locations[0].path = path;
      const problems = problemsOf(d);
      assert.equal(problems.length, 1, problems.join("\n"));
      assert.match(problems[0] ?? "", /^\/findings\/\d+\/locations\/0\/path: /);
    });
  }
  test("a name that holds two dots is a valid path", () => {
    const d = doc();
    const f = d.findings.find((x) => x.locations.length > 0);
    assert.ok(f?.locations[0]);
    f.locations[0].path = "src/..hidden/a..b.js";
    assert.deepEqual(problemsOf(d), []);
  });
});

test("the schema refuses an Evidence item without origin", () => {
  const d = doc();
  const f = d.findings.find((x) => x.evidence.length > 0);
  assert.ok(f?.evidence[0]);
  f.evidence[0].origin = "";
  const problems = problemsOf(d);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0] ?? "", /^\/findings\/\d+\/evidence\/0\/origin: /);
});

test("report_completeness has no missing_artifacts", () => {
  const d = doc();
  assert.equal("missing_artifacts" in d.report_completeness, false);
  d.report_completeness.missing_artifacts = [];
  const problems = problemsOf(d);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0] ?? "", /missing_artifacts/);
});
