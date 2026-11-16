// The Go build wrote the report schema 0.4.0, in which a Finding has no
// in_documentation, advisory_severity and dependency_scope (spec 20, ticket
// 04), the Docker facts of the Run have no parallel_checks
// (spec 16, ticket 20), report_completeness has no trusted_text_repaired
// (spec 21, ticket 10) and its redaction has neither unread_values (spec 21,
// ticket 03) nor env_names_left_readable (spec 21, ticket 05), and the native
// command of a test has no native_command_scope (spec 17, ticket 11): the Go
// build ran one test with it, the summary has no planned_catalog_entries
// (spec 20, ticket 12), and report_completeness still has missing_artifacts,
// which no producer ever filled (spec 22, ticket 04, finding M3), and the
// producer has no vcs_dirty (spec 24, ticket 02, schema 0.13.0). Its recorded
// answers (oracle files that may not be
// edited) hold Reports of that shape. The oracle tests read them through
// these helpers, so that everything else a recording says is still compared
// as recorded: the Go Report is upgraded to the current schema before this
// build reads it, or this build's Report is written back as Go wrote it
// before it is compared.
import assert from "node:assert/strict";

import { array, marshal, type ObjectShape } from "../gocompat/json.ts";
import { reasonCodes } from "./reason_codes.ts";
import { type Finding, FindingShape, SchemaVersion } from "./types.ts";

/** goSchemaVersion is the schema version the Go build wrote. */
const goSchemaVersion = "0.4.0";
/** schemaVersion is the schema version of this build. */
const schemaVersion = SchemaVersion;

/**
 * goAbsentFindingFields are the fields of a Finding that the Go build did not
 * write. A comparison with a recording that holds Findings stops comparing
 * advisory_severity and dependency_scope: the Go build put the words in
 * Evidence only, and the tests of spec 20 state the fields themselves.
 */
const goAbsentFindingFields = [
  "in_documentation",
  "advisory_severity",
  "dependency_scope",
];

/** GoFindingShape is FindingShape as the Go build wrote a Finding. */
export const GoFindingShape: ObjectShape = {
  kind: "object",
  fields: FindingShape.fields.filter(
    (f) => !goAbsentFindingFields.includes(f.key),
  ),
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
      .filter(
        (line) =>
          !/^"(in_documentation|advisory_severity|dependency_scope|planned_catalog_entries)":/.test(
            line.trimStart(),
          ),
      )
      .join("\n")
      // parallel_checks is the last field of the Docker facts: take it and the
      // comma of the line before it.
      .replace(/,\n *"parallel_checks": \d+\n/, "\n")
      // trusted_text_repaired is the last field of report_completeness.
      .replace(/,\n *"trusted_text_repaired": \d+\n/, "\n")
      // vcs_dirty is the last field of the producer.
      .replace(
        /(\n *"vcs_revision": (?:null|"[^"\n]*")),\n *"vcs_dirty": (?:true|false)\n/,
        "$1\n",
      )
      // missing_artifacts followed truncated_evidence_items, always empty.
      .replace(
        /^( *)"truncated_evidence_items": (\d+),\n/m,
        '$1"truncated_evidence_items": $2,\n$1"missing_artifacts": [],\n',
      )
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
 * Go build did not say) and no compose files named for a Service (""
 * and []). A document of another shape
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
  const producer = report.producer;
  if (
    typeof producer === "object" &&
    producer !== null &&
    !Array.isArray(producer)
  ) {
    // The Go build did not say whether its tree was dirty.
    (producer as Record<string, unknown>).vcs_dirty ??= false;
  }
  const run = report.run;
  if (typeof run === "object" && run !== null && !Array.isArray(run)) {
    const docker = (run as Record<string, unknown>).docker;
    if (typeof docker === "object" && docker !== null) {
      (docker as Record<string, unknown>).parallel_checks ??= 0;
    }
  }
  const summary = report.summary;
  if (
    typeof summary === "object" &&
    summary !== null &&
    !Array.isArray(summary)
  ) {
    // The Go build did not say how many Catalog entries were planned.
    (summary as Record<string, unknown>).planned_catalog_entries ??= 0;
  }
  const completeness = report.report_completeness;
  if (
    typeof completeness === "object" &&
    completeness !== null &&
    !Array.isArray(completeness)
  ) {
    (completeness as Record<string, unknown>).trusted_text_repaired ??= 0;
    // The Go build wrote a list nobody filled; the schema 0.12.0 has no such
    // field (spec 22, ticket 04).
    delete (completeness as Record<string, unknown>).missing_artifacts;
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
  if (Array.isArray(report.services)) {
    for (const sv of report.services as unknown[]) {
      if (typeof sv === "object" && sv !== null && !Array.isArray(sv)) {
        // The Go build did not name the compose files of a Service.
        const service = sv as Record<string, unknown>;
        service.compose_file ??= "";
        service.other_compose_files ??= [];
      }
    }
  }
  // The schema's reason codes are a closed list (spec 22). The Go build's
  // fixture used the code "x" for a Limitation, and the Finding that names it;
  // the list has no such code, so the document says findings_cut instead.
  if (Array.isArray(report.limitations)) {
    for (const l of report.limitations as unknown[]) {
      if (typeof l === "object" && l !== null && !Array.isArray(l)) {
        const limitation = l as Record<string, unknown>;
        if (!inList(limitation.reason_code)) {
          limitation.reason_code = "findings_cut";
        }
      }
    }
  }
  if (Array.isArray(report.findings)) {
    for (const f of report.findings as unknown[]) {
      if (typeof f === "object" && f !== null && !Array.isArray(f)) {
        const finding = f as Record<string, unknown>;
        finding.in_documentation ??= false;
        if (Array.isArray(finding.limitations)) {
          finding.limitations = (finding.limitations as unknown[]).map((c) =>
            inList(c) ? c : "findings_cut",
          );
        }
        // The Go build's fixture named a stack trace "stack"; the schema's
        // enum of Evidence kinds (0.12.0, spec 22, finding M11) says
        // "stack_trace", the kind the code assigns.
        if (Array.isArray(finding.evidence)) {
          for (const e of finding.evidence as unknown[]) {
            if (typeof e === "object" && e !== null) {
              const item = e as Record<string, unknown>;
              if (item.kind === "stack") {
                item.kind = "stack_trace";
              }
            }
          }
        }
        // The Go build kept the words in Evidence only: a Finding of
        // security.dependencies gets them from there, as the Check now does.
        const word = (kind: string, words: readonly string[]): string | null =>
          finding.check_id === "security.dependencies"
            ? evidenceWord(finding.evidence, kind, words)
            : null;
        finding.advisory_severity ??= word("advisory_severity", [
          "critical",
          "high",
          "moderate",
          "low",
        ]);
        finding.dependency_scope ??= word("dependency_scope", ["prod", "dev"]);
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

/** inList says whether a Go document's code is on the list of reason codes. */
function inList(code: unknown): boolean {
  return (
    typeof code === "string" &&
    (reasonCodes as readonly string[]).includes(code)
  );
}

/** evidenceWord is the text of the first Evidence item of a kind when it is one of words, else "unknown". */
function evidenceWord(
  evidence: unknown,
  kind: string,
  words: readonly string[],
): string {
  if (Array.isArray(evidence)) {
    for (const e of evidence as unknown[]) {
      if (typeof e === "object" && e !== null) {
        const item = e as Record<string, unknown>;
        if (item.kind === kind) {
          return typeof item.text === "string" && words.includes(item.text)
            ? item.text
            : "unknown";
        }
      }
    }
  }
  return "unknown";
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
  const inserts: { at: number; add: string; remove?: number }[] = [];
  // The list missing_artifacts, which no producer filled, is gone from
  // report_completeness (schema 0.12.0, spec 22, ticket 04).
  for (const m of text.matchAll(/^ *"missing_artifacts": \[\],\n/gm)) {
    inserts.push({ at: m.index, add: "", remove: m[0].length });
  }
  // A code that is not on the list of reason codes (the Go fixture's "x") is
  // replaced by findings_cut, in a Limitation and in the Finding that names it.
  const stand = '"findings_cut"';
  for (const m of text.matchAll(/"reason_code": ("[^"\n]*")/g)) {
    const word = m[1] ?? "";
    if (!inList(word.slice(1, -1))) {
      inserts.push({
        at: m.index + m[0].length - word.length,
        remove: word.length,
        add: stand,
      });
    }
  }
  for (const m of text.matchAll(/"limitations": \[\n((?: *"[^"\n]*",?\n)*)/g)) {
    let at = m.index + m[0].length - (m[1] ?? "").length;
    for (const line of (m[1] ?? "").split("\n")) {
      const q = /"[^"\n]*"/.exec(line);
      if (q !== null && !inList(q[0].slice(1, -1))) {
        inserts.push({
          at: at + q.index,
          remove: q[0].length,
          add: stand,
        });
      }
      at += line.length + 1;
    }
  }
  for (const m of text.matchAll(/^( *)"in_test_code": [a-z]+,\n/gm)) {
    inserts.push({
      at: m.index + m[0].length,
      add:
        `${m[1] ?? ""}"in_documentation": false,\n` +
        `${m[1] ?? ""}"advisory_severity": null,\n` +
        `${m[1] ?? ""}"dependency_scope": null,\n`,
    });
  }
  // The Go build's fixture named a stack trace "stack", which the schema 0.12.0
  // says "stack_trace" (spec 22, finding M11): the rest of the word follows.
  for (const m of text.matchAll(/^( *)"kind": "stack(?=",?\n)/gm)) {
    inserts.push({ at: m.index + m[0].length, add: "_trace" });
  }
  // The compose files of a Service (schema 0.11.0, spec 19) follow its
  // declared image; the Go build did not name them.
  for (const m of text.matchAll(/^( *)"declared_image": "[^"\n]*",\n/gm)) {
    inserts.push({
      at: m.index + m[0].length,
      add:
        `${m[1] ?? ""}"compose_file": "",\n` +
        `${m[1] ?? ""}"other_compose_files": [],\n`,
    });
  }
  // network_isolation is the field after the Completeness of the summary: the
  // planned count goes before it.
  for (const m of text.matchAll(/^( *)"network_isolation": /gm)) {
    inserts.push({
      at: m.index,
      add: `${m[1] ?? ""}"planned_catalog_entries": 0,\n`,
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
  // vcs_revision is the last field of the producer: vcs_dirty follows it,
  // after a comma (schema 0.13.0, spec 24, ticket 02).
  for (const m of text.matchAll(/^( *)"vcs_revision": (?:null|"[^"\n]*")$/gm)) {
    inserts.push({
      at: m.index + m[0].length,
      add: `,\n${m[1] ?? ""}"vcs_dirty": false`,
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
  const goVersion = `"schema_version": "${goSchemaVersion}"`;
  const versionEnd = text.includes(goVersion)
    ? text.indexOf(goVersion) + goVersion.length
    : Infinity;
  let out = "";
  let last = 0;
  for (const ins of inserts) {
    out += text.slice(last, ins.at) + ins.add;
    last = ins.at + (ins.remove ?? 0);
  }
  out += text.slice(last);
  return {
    text: out.replace(
      `"schema_version": "${goSchemaVersion}"`,
      `"schema_version": "${schemaVersion}"`,
    ),
    shift: (offset, isEnd = false) =>
      offset +
      // The version of this build is longer than the Go build's.
      (offset >= versionEnd
        ? schemaVersion.length - goSchemaVersion.length
        : 0) +
      inserts.reduce((n, i) => {
        const remove = i.remove ?? 0;
        // A replacement counts once the offset is past what it replaced.
        const past =
          remove > 0
            ? offset >= i.at + remove
            : isEnd
              ? offset > i.at
              : offset >= i.at;
        return past ? n + i.add.length - remove : n;
      }, 0),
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
  // The version of this build is longer than the Go build's: its last
  // characters are what the Go text did not have.
  const version = `"schema_version": "${schemaVersion}"`;
  const versionAt = text.indexOf(version);
  const longer = schemaVersion.length - goSchemaVersion.length;
  if (versionAt >= 0 && longer > 0) {
    added.push({ at: versionAt + version.length - 1 - longer, length: longer });
  }
  for (const c of text.matchAll(
    /^ *"compose_file": "[^"\n]*",\n *"other_compose_files": (?:\[\]|\[\n(?: *"[^"\n]*",?\n)* *\]),\n/gm,
  )) {
    added.push({ at: c.index, length: c[0].length });
  }
  // The Go text had a line "missing_artifacts": [], before the redaction
  // object of report_completeness, which this build's text does not have: a
  // negative length. It is as long as the line of the key before it.
  const truncated = /^( *)"truncated_evidence_items": \d+,\n/m.exec(text);
  if (truncated !== null) {
    const indent = (truncated[1] ?? "").length;
    added.push({
      at: truncated.index + truncated[0].length,
      length: -(indent + `"missing_artifacts": [],\n`.length),
    });
  }
  const dirty =
    /^( *"vcs_revision": (?:null|"[^"\n]*"))(,\n *"vcs_dirty": (?:true|false))$/m.exec(
      text,
    );
  if (dirty !== null) {
    const length = (dirty[2] ?? "").length;
    added.push({ at: dirty.index + dirty[0].length - length, length });
  }
  const planned = /^ *"planned_catalog_entries": \d+,\n/m.exec(text);
  if (planned !== null) {
    added.push({ at: planned.index, length: planned[0].length });
  }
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
    places.reduce((n, p) => {
      if (p.length < 0) {
        // A line the Go text had: a place inside it moves to where it was.
        return offset >= p.at - p.length
          ? n + p.length
          : offset > p.at
            ? n + p.at - offset
            : n;
      }
      return (isEnd ? offset > p.at : offset >= p.at) ? n + p.length : n;
    }, 0);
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
