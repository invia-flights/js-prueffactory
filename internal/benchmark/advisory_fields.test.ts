import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  advisoryFields,
  evidence,
  type FindingMod,
  scoredProject,
} from "../resultset/resultsettest/scored.testutil.ts";
import { part, score } from "./benchmark.testutil.ts";

// Spec 20, finding S2: the scorer reads the advisory severity and the
// dependency scope from two fields of the Finding, whose values the schema
// fixes, and not from Evidence text, which redaction may rewrite.

const fields = advisoryFields;

function vulnerabilities(...advisories: FindingMod[][]): number | null {
  const p = scoredProject();
  advisories.forEach((mods, i) => {
    p.add("security.dependencies", `GHSA-${String(i)}`, false, ...mods);
  });
  return part(score(p).benchmark, "vulnerabilities").raw_value;
}

describe("the Vulnerabilities part reads the fields of the Finding", () => {
  test("Evidence that redaction replaced does not change the part", () => {
    // `.env` held AUTH_LEVEL=high and KEY_ROTATION=critical: both words are
    // registered and the Evidence texts read [REDACTED] in the Report.
    const plain = vulnerabilities(
      [
        fields("high", "prod"),
        evidence("advisory_severity", "high"),
        evidence("dependency_scope", "prod"),
      ],
      [
        fields("critical", "dev"),
        evidence("advisory_severity", "critical"),
        evidence("dependency_scope", "dev"),
      ],
    );
    const redacted = vulnerabilities(
      [fields("high", "prod"), evidence("advisory_severity", "[REDACTED]")],
      [
        fields("critical", "dev"),
        evidence("advisory_severity", "[REDACTED]"),
        evidence("dependency_scope", "[REDACTED]"),
      ],
    );
    assert.equal(plain, 7.5);
    assert.equal(redacted, plain);
  });

  test("the fields decide, whatever the Evidence says", () => {
    assert.equal(
      vulnerabilities([
        fields("high", "dev"),
        evidence("advisory_severity", "critical"),
        evidence("dependency_scope", "prod"),
      ]),
      1.25,
    );
  });

  const unknownCases: [string, string, string, number][] = [
    ["unknown severity counts as moderate", "unknown", "prod", 2],
    ["unknown scope counts as production", "high", "unknown", 5],
    ["both unknown count as moderate in production", "unknown", "unknown", 2],
  ];
  for (const [name, severity, scope, want] of unknownCases) {
    test(name, () => {
      assert.equal(
        vulnerabilities([
          fields(severity, scope),
          evidence("dependency_scope", "dev"),
        ]),
        want,
      );
    });
  }
});
