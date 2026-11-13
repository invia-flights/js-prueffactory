// The Go build wrote the report schema 0.4.0, in which a Finding has no
// in_documentation, the Docker facts of the Run have no parallel_checks
// (spec 16, ticket 20), report_completeness has no trusted_text_repaired
// (spec 21, ticket 10) and its redaction has neither unread_values (spec 21,
// ticket 03) nor env_names_left_readable (spec 21, ticket 05), and the native
// command of a test has no native_command_scope (spec 17, ticket 11): the Go
// build ran one test with it. Its recorded
// answers (oracle files that may not be
// edited) hold Reports of that shape. The oracle tests read them through
// these helpers, so that everything else a recording says is still compared
// as recorded: the Go Report is upgraded to the current schema before this
// build reads it, or this build's Report is written back as Go wrote it
// before it is compared.
import assert from "node:assert/strict";

import { array, marshal, type ObjectShape } from "../gocompat/json.ts";
import { type Finding, FindingShape, SchemaVersion } from "./types.ts";

/** goSchemaVersion is the schema version the Go build wrote. */
const goSchemaVersion = "0.4.0";
/** schemaVersion is the schema version of this build. */
const schemaVersion = SchemaVersion;

/** GoFindingShape is FindingShape as the Go build wrote a Finding. */
export const GoFindingShape: ObjectShape = {
  kind: "object",
  fields: FindingShape.fields.filter((f) => f.key !== "in_documentation"),
};

/**
 * goHash is the file_sha256 of a location as the Go build wrote it. Go wrote
 * "" where the path is not a regular file of the Snapshot; this build writes
 * null (spec 15, finding M1) and never "". The oracle files record the Go
 * answer, so the comparison states the new value itself: a null is "" on the
 * Go side, and an empty string from this build is a failure.
 */
export function goHash(hash: string | null): string {
  assert.notEqual(hash, "", "a location has an empty file_sha256");
  return hash ?? "";
}

/** goFindingsJSON writes Findings as the Go build wrote them. */
export function goFindingsJSON(fs: readonly Finding[]): string {
  const asGo = fs.map((f) => ({
    ...f,
    locations: f.locations.map((l) => ({
      ...l,
      file_sha256: goHash(l.file_sha256),
    })),
  }));
  return marshal(asGo, array(GoFindingShape));
}

/**
 * asGoReport turns the text of a report.json of this build into the text the
 * Go build wrote for the same Report: the old schema version and no
 * in_documentation.
 */
export function asGoReport(json: string): string {
  return (
    withoutAddedFields(json)
      .split("\n")
      .filter((line) => !line.trimStart().startsWith('"in_documentation":'))
      .join("\n")
      // parallel_checks is the last field of the Docker facts: take it and the
      // comma of the line before it.
      .replace(/,\n *"parallel_checks": \d+\n/, "\n")
      // trusted_text_repaired is the last field of report_completeness.
      .replace(/,\n *"trusted_text_repaired": \d+\n/, "\n")
      // native_command_scope is the last field of the test of a Finding's
      // reproduction.
      .replaceAll(/,\n *"native_command_scope": "[a-z_]+"/g, "")
      .replace(
        `"schema_version": "${schemaVersion}"`,
        `"schema_version": "${goSchemaVersion}"`,
      )
  );
}

/**
 * upgradeGoDocument returns the Report document the Go build wrote as the
 * current schema holds it: the new version, in_documentation false on every
 * Finding (the Go build had no Documentation) and no parallel Checks (0, the
 * Go build did not say). A document of another shape
 * is returned as it is.
 */
export function upgradeGoDocument(doc: unknown): unknown {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return doc;
  }
  const report = doc as Record<string, unknown>;
  if (report.schema_version === goSchemaVersion) {
    report.schema_version = schemaVersion;
  }
  const run = report.run;
  if (typeof run === "object" && run !== null && !Array.isArray(run)) {
    const docker = (run as Record<string, unknown>).docker;
    if (typeof docker === "object" && docker !== null) {
      (docker as Record<string, unknown>).parallel_checks ??= 0;
    }
  }
  const completeness = report.report_completeness;
  if (
    typeof completeness === "object" &&
    completeness !== null &&
    !Array.isArray(completeness)
  ) {
    (completeness as Record<string, unknown>).trusted_text_repaired ??= 0;
    const redaction = (completeness as Record<string, unknown>).redaction;
    if (
      typeof redaction === "object" &&
      redaction !== null &&
      !Array.isArray(redaction)
    ) {
      (redaction as Record<string, unknown>).unread_values ??= 0;
      (redaction as Record<string, unknown>).env_names_left_readable ??= [];
    }
  }
  if (Array.isArray(report.findings)) {
    for (const f of report.findings as unknown[]) {
      if (typeof f === "object" && f !== null && !Array.isArray(f)) {
        const finding = f as Record<string, unknown>;
        finding.in_documentation ??= false;
        const repro = finding.reproduction;
        if (typeof repro === "object" && repro !== null) {
          const test = (repro as Record<string, unknown>).test;
          if (typeof test === "object" && test !== null) {
            // The Go build's command ran the one test.
            (test as Record<string, unknown>).native_command_scope ??= "test";
          }
        }
      }
    }
  }
  return report;
}

/** nativeCommand finds a native_command array, to its closing bracket. */
const nativeCommand = /^( *)"native_command": \[\n(?: *".*",?\n)*\1\]/gm;

/** UpgradedText is a Go report.json as the current schema holds it. */
export interface UpgradedText {
  text: string;
  /**
   * shift maps a byte offset of the Go text to the offset of the same place
   * in the upgraded text, for the oracle cases that splice bytes. The end of
   * a span (isEnd) stays before what was inserted at that place: a splice
   * that ends at the number of memory_bytes keeps the field that follows it.
   */
  shift: (offset: number, isEnd?: boolean) => number;
}

/**
 * upgradeGoText is upgradeGoDocument on the bytes of a report.json: it
 * changes the schema version and inserts a line "in_documentation": false
 * after every line of in_test_code and a field parallel_checks: 0 after
 * memory_bytes, and keeps everything else, so a case
 * that damages the text at a byte offset still can.
 */
export function upgradeGoText(text: string): UpgradedText {
  // Every insert is a place in the Go text and the text that goes there.
  const inserts: { at: number; add: string }[] = [];
  for (const m of text.matchAll(/^( *)"in_test_code": [a-z]+,\n/gm)) {
    inserts.push({
      at: m.index + m[0].length,
      add: `${m[1] ?? ""}"in_documentation": false,\n`,
    });
  }
  // native_command is the last field of the test of a reproduction: the
  // scope, which the Go build did not write, follows its closing bracket.
  for (const m of text.matchAll(nativeCommand)) {
    inserts.push({
      at: m.index + m[0].length,
      add: `,\n${m[1] ?? ""}"native_command_scope": "test"`,
    });
  }
  // memory_bytes is the last field of the Docker facts: the new one follows
  // its number, after a comma.
  for (const m of text.matchAll(/^( *)"memory_bytes": \d+$/gm)) {
    inserts.push({
      at: m.index + m[0].length,
      add: `,\n${m[1] ?? ""}"parallel_checks": 0`,
    });
  }
  // The closing brace of the redaction object is the last thing in
  // report_completeness: the new field follows it, after a comma.
  const redaction = redactionEnd(text);
  if (redaction !== null) {
    // unread_values and env_names_left_readable are the last two fields inside
    // the redaction object.
    inserts.push({
      at: redaction.inner,
      add:
        `,\n${redaction.indent}  "unread_values": 0` +
        `,\n${redaction.indent}  "env_names_left_readable": []`,
    });
    inserts.push({
      at: redaction.at,
      add: `,\n${redaction.indent}"trusted_text_repaired": 0`,
    });
  }
  inserts.sort((a, b) => a.at - b.at);
  let out = "";
  let last = 0;
  for (const ins of inserts) {
    out += text.slice(last, ins.at) + ins.add;
    last = ins.at;
  }
  out += text.slice(last);
  return {
    text: out.replace(
      `"schema_version": "${goSchemaVersion}"`,
      `"schema_version": "${schemaVersion}"`,
    ),
    shift: (offset, isEnd = false) =>
      offset +
      inserts.reduce(
        (n, i) =>
          (isEnd ? offset > i.at : offset >= i.at) ? n + i.add.length : n,
        0,
      ),
  };
}

/**
 * shiftOfCurrentGolden is UpgradedText.shift for a golden report.json of this
 * build, which already has the fields parallel_checks and
 * trusted_text_repaired: it maps a byte offset recorded in the golden Report
 * of the Go build, which had neither, to the same place in the current text.
 */
export function shiftOfCurrentGolden(
  text: string,
): (offset: number, isEnd?: boolean) => number {
  // Every place where this build's text holds something the Go text did not:
  // where it starts in the current text and how long it is.
  const added: { at: number; length: number }[] = [];
  const m = /^( *)"memory_bytes": \d+(,\n *"parallel_checks": \d+)$/m.exec(
    text,
  );
  if (m !== null) {
    const length = (m[2] ?? "").length;
    added.push({ at: m.index + m[0].length - length, length });
  }
  for (const n of text.matchAll(
    new RegExp(
      nativeCommand.source + /(,\n *"native_command_scope": "[a-z_]+")/.source,
      "gm",
    ),
  )) {
    const length = (n[2] ?? "").length;
    added.push({ at: n.index + n[0].length - length, length });
  }
  const redaction = redactionEnd(text);
  const field = /^,\n *"trusted_text_repaired": \d+/.exec(
    text.slice(redaction?.at ?? text.length),
  );
  if (redaction !== null && field !== null) {
    added.push({ at: redaction.at, length: field[0].length });
  }
  const fields = redaction === null ? -1 : addedFieldsStart(text, redaction);
  if (redaction !== null && fields >= 0) {
    added.push({ at: fields, length: redaction.inner - fields });
  }
  added.sort((a, b) => a.at - b.at);
  // The places in the Go text: what an earlier addition inserted is not there.
  let before = 0;
  const places = added.map((a) => {
    const place = { at: a.at - before, length: a.length };
    before += a.length;
    return place;
  });
  return (offset, isEnd = false) =>
    offset +
    places.reduce(
      (n, p) => ((isEnd ? offset > p.at : offset >= p.at) ? n + p.length : n),
      0,
    );
}

/**
/**
 * addedFieldsStart is where the two fields unread_values and
 * env_names_left_readable, which this build writes as the last fields of the
 * redaction object, start in the text (at the comma and line break before
 * unread_values; they end where the object's last field ends,
 * redaction.inner), or -1 when the text has none, as the Go build's has not.
 */
function addedFieldsStart(
  text: string,
  redaction: { from: number; inner: number; indent: string },
): number {
  const head = `,\n${redaction.indent}  "unread_values": `;
  const start = text.lastIndexOf(head, redaction.inner);
  return start > redaction.from ? start : -1;
}

/** withoutAddedFields takes the two fields unread_values and env_names_left_readable out of the text of a report.json of this build. */
function withoutAddedFields(json: string): string {
  const redaction = redactionEnd(json);
  if (redaction === null) {
    return json;
  }
  const start = addedFieldsStart(json, redaction);
  return start < 0 ? json : json.slice(0, start) + json.slice(redaction.inner);
}

/**
 * redactionEnd finds where the "redaction" object of report_completeness ends
 * in the text of a report.json: the offset after its closing brace (at), the
 * offset where its last field ends (inner), and the indentation of its key.
 */
function redactionEnd(
  text: string,
): { at: number; inner: number; from: number; indent: string } | null {
  const m = /^( *)"redaction": \{$/m.exec(text);
  if (m === null) {
    return null;
  }
  const indent = m[1] ?? "";
  const close = text.indexOf(`\n${indent}}`, m.index);
  if (close < 0) {
    return null;
  }
  return {
    at: close + 1 + indent.length + 1,
    inner: close,
    from: m.index,
    indent,
  };
}
