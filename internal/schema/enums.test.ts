import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { marshal } from "../gocompat/json.ts";
import { populated } from "../resultset/resultsettest/populated.testutil.ts";
import {
  EvidenceKinds,
  FileClasses,
  LocationRoles,
  ReportShape,
  ServiceStatuses,
} from "../resultset/types.ts";
import { FileName, validate } from "./schema.ts";

// Spec 22, ticket 01 (finding M11): File class, Service status, Evidence kind
// and location role are closed vocabularies of report.json. A consumer writes
// a complete switch over each, so the schema lists exactly the values the code
// assigns, and every list the code has is the one the schema has.

interface Doc {
  inventory: { suppressions: { file_class: string }[] };
  services: { status: string }[];
  findings: {
    locations: { role: string }[];
    evidence: { kind: string }[];
  }[];
}

/** reportOf is the Report of the populated result set, changed by `change`. */
function reportOf(change: (doc: Doc) => void): Buffer {
  const doc = JSON.parse(marshal(populated(), ReportShape)) as Doc;
  change(doc);
  return Buffer.from(JSON.stringify(doc), "utf8");
}

describe("a Report with a file of the File class Documentation", () => {
  test("validates against the schema that ships next to it", () => {
    const report = reportOf((doc) => {
      const row = doc.inventory.suppressions[0];
      assert.ok(row);
      row.file_class = "documentation";
    });
    assert.deepEqual(validate(report), []);
  });
});

describe("a value outside an enum is rejected and the problem names the field", () => {
  const cases: [string, string, (doc: Doc, value: string) => void][] = [
    [
      "File class",
      "/inventory/suppressions/0/file_class",
      (doc, value) => {
        const row = doc.inventory.suppressions[0];
        assert.ok(row);
        row.file_class = value;
      },
    ],
    [
      "Service status",
      "/services/0/status",
      (doc, value) => {
        const row = doc.services[0];
        assert.ok(row);
        row.status = value;
      },
    ],
    [
      "Evidence kind",
      "/findings/0/evidence/0/kind",
      (doc, value) => {
        const item = doc.findings[0]?.evidence[0];
        assert.ok(item);
        item.kind = value;
      },
    ],
    [
      "location role",
      "/findings/0/locations/0/role",
      (doc, value) => {
        const item = doc.findings[0]?.locations[0];
        assert.ok(item);
        item.role = value;
      },
    ],
  ];
  for (const [name, pointer, set] of cases) {
    test(name, () => {
      const problems = validate(
        reportOf((doc) => {
          set(doc, "not_a_value");
        }),
      );
      assert.equal(problems.length, 1, problems.join("\n"));
      const problem = problems[0] ?? "";
      assert.ok(problem.startsWith(pointer + ": "), problem);
      assert.ok(problem.includes("value must be one of"), problem);
    });
  }
});

describe("every value list of the code is the enum of the schema", () => {
  const schema = JSON.parse(
    readFileSync(new URL(FileName, import.meta.url), "utf8"),
  ) as { $defs: Record<string, { enum?: string[] }> };

  const lists: [string, readonly string[]][] = [
    ["file_class", FileClasses],
    ["service_status", ServiceStatuses],
    ["evidence_kind", EvidenceKinds],
    ["location_role", LocationRoles],
  ];
  for (const [def, list] of lists) {
    test(`$defs.${def}`, () => {
      const values = schema.$defs[def]?.enum;
      assert.ok(values !== undefined, `no enum at $defs.${def}`);
      assert.deepEqual([...values].sort(), [...list].sort());
    });
  }
});
