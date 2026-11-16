// What the generators and the compare helper of schema.drift left, turned
// into Findings, diff artifacts and Limitations (Go: schema_drift_results.go).
import { createHash } from "node:crypto";

import type { GeneratorScript } from "../discovery/generators.ts";
import { quoteJSONString } from "../gocompat/json.ts";
import { base, clean, isAbs, join } from "../gocompat/path.ts";
import { compareBytes, trimRight } from "../gocompat/strings.ts";
import { unquote } from "../gocompat/unmarshal.ts";
import { goString } from "../gocompat/utf8.ts";
import type { Redactor } from "../redact/redact.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  type Artifact,
  ConfidenceConfirmed,
  type Evidence,
  type Finding,
  KindDefect,
  KindHint,
  type Limitation,
  MaxEvidenceBytes,
  SeverityNote,
  SeverityWarning,
  StatusCompleted,
  StatusPartial,
} from "../resultset/types.ts";
import { newArtifact, newFinding } from "../resultset/zero.ts";
import {
  redactedByteString,
  redactedCutByteString,
  redactedLastBytes,
} from "./cut_redacted.ts";
import { cutList } from "./cut_text.ts";
import { unifiedDiff } from "./schema_drift_diff.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { maxProjectFileBytes } from "./readcap.ts";
import {
  driftMaxYAMLBytes,
  driftMaxYAMLNodes,
  yamlAsJSON,
  type YAMLCut,
} from "./schema_drift_yaml.ts";
import { jsonKind } from "./json_kind.ts";
import type { Turns } from "./turns.ts";
import { readStructuredBytes, structuredText } from "./structured_file.ts";
import { structuredKindOf } from "./structured_parse.ts";
import {
  type ReasonCode,
  yamlComparedAsText,
} from "../resultset/reason_codes.ts";
import { shownPath, shownWord } from "./shown_text.ts";
import { ruleDriftChanged } from "./names.ts";
import { appendAll } from "../gocompat/append.ts";

export const schemaDriftID = "schema.drift";

export const ruleDriftCreated = "schema-drift.created";
export const ruleDriftFailed = "schema-drift.generator-failed";

/**
 * driftDiffCap is the most bytes of a diff artifact. A longer diff is cut at
 * a line and says so.
 */
export const driftDiffCap = 256 << 10;
/** driftOutputTail is how much of a failed generator's output is kept. */
const driftOutputTail = 4096;
/**
 * driftMaxFindings caps the Findings of each kind in one package, so that a
 * generator that rewrites thousands of files cannot flood the Report.
 */
const driftMaxFindings = 200;

const reasonFailed = "generator_failed";
const reasonNotFinished = "generator_not_finished";
const reasonDriftTooLarge = "files_too_large_to_compare";
const reasonDriftCut = "findings_cut";

/** byteWords is a size in bytes as the Report words it: whole MiB, else bytes. */
function byteWords(n: bigint): string {
  const mib = 1024n * 1024n;
  return n % mib === 0n ? `${String(n / mib)} MiB` : `${String(n)} bytes`;
}

/** durationWords is a limit in milliseconds as the Report words it: whole minutes, else seconds, else milliseconds. */
function durationWords(ms: number): string {
  const plural = (n: number, unit: string): string =>
    `${String(n)} ${unit}${n === 1 ? "" : "s"}`;
  if (ms % 60_000 === 0) return plural(ms / 60_000, "minute");
  if (ms % 1000 === 0) return plural(ms / 1000, "second");
  return `${String(ms)} milliseconds`;
}

/**
 * DriftCompareOutput is what the compare helper of the generators' copy
 * reports: the files whose content the generators changed.
 */
export interface DriftCompareOutput {
  /**
   * changed holds the files that exist in the Snapshot with other bytes
   * than the generators left, with the generated content.
   */
  changed: DriftFile[];
  /** created holds the files the generators made that the Snapshot lacks. */
  created: DriftFile[];
  /**
   * limits are the two limits the helper applied, in bytes: the most it
   * carries of one changed file and of all changed files together. A changed
   * file over either comes without its content (DriftFile.too_large).
   */
  limits: { maxFile: bigint; maxTotal: bigint };
}

/** DriftFile is one file of the compare helper's report. */
export interface DriftFile {
  /** path is relative to the project root, with forward slashes. */
  path: string;
  size: bigint;
  /**
   * content is the generated content in base64. It is empty for a created
   * file, and for a file the helper left unread because of tooLarge.
   */
  content: string;
  too_large: boolean;
}

/** DriftFailure is a generator script that exited with an error. */
export interface DriftFailure {
  script: GeneratorScript;
  exitCode: number;
  oom: boolean;
  /** output is what the script wrote, standard output and then standard error. */
  output: Uint8Array;
}

/**
 * driftResult turns what the generators and the compare helper left into
 * the Check's Result. scripts are all the generator scripts that ran, in
 * order; unfinished are those that were stopped at their time limit.
 */
export async function driftResult(
  turns: Turns,
  input: Input,
  scripts: readonly GeneratorScript[],
  failures: readonly DriftFailure[],
  out: DriftCompareOutput,
  unfinished: readonly GeneratorScript[] = [],
): Promise<Result> {
  const findings: Finding[] = [];
  /** textCut holds the YAML files that differ as text because values were too large to compare. */
  const textCut: string[] = [];
  const artifacts: Artifact[] = [];
  const limitations: Limitation[] = [];
  const res: Result = { status: StatusCompleted };
  const names = shownScriptNames(scripts);

  const changed = [...out.changed].sort((a, b) => compareBytes(a.path, b.path));
  // Files the helper left without content (over its limits), and committed
  // files over the size the tool reads.
  const tooLarge: string[] = [];
  const committedTooLarge: string[] = [];
  let cut = 0;
  let nChanged = 0;
  const used = new Set<string>();
  for (const f of changed) {
    await turns.next();
    if (!validDriftPath(f.path)) {
      continue;
    }
    if (f.too_large) {
      tooLarge.push(f.path);
      continue;
    }
    const generatedBytes = decodeStdBase64(f.content);
    if (generatedBytes === undefined) {
      continue;
    }
    const committed = readStructuredBytes(input.snapshotDir, f.path);
    if (!(committed instanceof Uint8Array)) {
      if (committed.kind === "too_large") {
        committedTooLarge.push(f.path);
      }
      continue;
    }
    const [diff, differs, compared, valuesCut] = await driftDiff(
      f.path,
      committed,
      generatedBytes,
      turns,
    );
    if (!differs) {
      continue;
    }
    if (++nChanged > driftMaxFindings) {
      cut++;
      continue;
    }
    if (valuesCut !== null) {
      textCut.push(f.path);
    }
    const artifact = driftDiffArtifact(
      input.redactor,
      input.context.id,
      f.path,
      diff,
      used,
    );
    artifacts.push(artifact);
    findings.push(
      driftChangedFinding(input, f.path, names, artifact, compared),
    );
  }

  const created = [...out.created].sort((a, b) => compareBytes(a.path, b.path));
  let nCreated = 0;
  for (const f of created) {
    if (!validDriftPath(f.path)) {
      continue;
    }
    if (++nCreated > driftMaxFindings) {
      cut++;
      continue;
    }
    findings.push(driftCreatedFinding(input, f.path, names));
  }

  for (const fl of failures) {
    findings.push(driftFailedFinding(input, fl));
  }
  // Why the Check is partial, most telling first: a generator that failed, one
  // that did not finish, a changed file that was not compared.
  const why: [code: ReasonCode, reason: string][] = [];
  const firstFailure = failures[0];
  if (firstFailure !== undefined) {
    why.push([
      reasonFailed,
      `${String(failures.length)} of ${String(scripts.length)} generator script(s) failed, for example ${shownWord(firstFailure.script.name, "script name")}; the cause may be missing network or credentials, so the drift of this package is unknown`,
    ]);
  }
  if (unfinished.length > 0) {
    const named = cutList(
      unfinished.map((s) => shownWord(s.name, "script name")),
      5,
    ).join(", ");
    const message = `${String(unfinished.length)} of ${String(scripts.length)} generator script(s) did not finish within ${durationWords(input.limits.generatorMs)} and were stopped: ${named}. The files they wrote until then were compared as they were and may be incomplete; the files they would have written are missing from the comparison`;
    limitations.push({
      reason_code: reasonNotFinished,
      check_id: schemaDriftID,
      path: null,
      message,
    });
    why.push([reasonNotFinished, message]);
  }
  if (tooLarge.length > 0) {
    const message = `${String(tooLarge.length)} generated file(s) were not compared because they are over the limits of the comparison, ${byteWords(out.limits.maxFile)} for one file and ${byteWords(out.limits.maxTotal)} for all changed files together: ${cutList(tooLarge.map(shownPath), 20).join(", ")}`;
    limitations.push({
      reason_code: reasonDriftTooLarge,
      check_id: schemaDriftID,
      path: null,
      message,
    });
    why.push([reasonDriftTooLarge, message]);
  }
  if (committedTooLarge.length > 0) {
    limitations.push({
      reason_code: reasonDriftTooLarge,
      check_id: schemaDriftID,
      path: null,
      message: `${String(committedTooLarge.length)} committed file(s) are over ${String(maxProjectFileBytes >> 20)} MiB and were not compared: ${cutList(committedTooLarge.map(shownPath), 20).join(", ")}`,
    });
    if (!why.some(([c]) => c === reasonDriftTooLarge)) {
      why.push([
        reasonDriftTooLarge,
        `${String(committedTooLarge.length)} committed file(s) are over ${String(maxProjectFileBytes >> 20)} MiB and were not compared`,
      ]);
    }
  }
  const [firstCode, firstReason] = why[0] ?? [undefined, ""];
  if (firstCode !== undefined) {
    res.status = StatusPartial;
    res.reasonCode = firstCode;
    res.reason = firstReason;
    const later = why.slice(1).map(([, r]) => r);
    if (later.length > 0) {
      res.reason += ". Also: " + later.join(". Also: ");
    }
  }
  if (textCut.length > 0) {
    limitations.push({
      reason_code: yamlComparedAsText,
      check_id: schemaDriftID,
      path: null,
      message: `${String(textCut.length)} changed YAML file(s) were compared as text, not as parsed values, because their values are too large once the aliases are expanded (more than ${String(driftMaxYAMLNodes)} nodes or ${String(driftMaxYAMLBytes >> 20)} MiB of text), so a difference that is only one of formatting or key order may be reported as drift: ${cutList(textCut.map(shownPath), 20).join(", ")}`,
    });
  }
  if (cut > 0) {
    limitations.push({
      reason_code: reasonDriftCut,
      check_id: schemaDriftID,
      path: null,
      message: `${String(cut)} Finding(s) were left out: a package reports at most ${String(driftMaxFindings)} changed and ${String(driftMaxFindings)} created files`,
    });
  }
  if (findings.length > 0) res.findings = findings;
  if (artifacts.length > 0) res.artifacts = artifacts;
  if (limitations.length > 0) res.limitations = limitations;
  return res;
}

/**
 * decodeStdBase64 is Go's base64.StdEncoding.DecodeString: padded, the
 * standard alphabet, line feeds and carriage returns ignored. It returns
 * undefined where Go returns an error.
 */
function decodeStdBase64(s: string): Uint8Array | undefined {
  const t = s.replace(/[\r\n]/g, "");
  if (
    t.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(t)
  ) {
    return undefined;
  }
  return Buffer.from(t, "base64");
}

/**
 * validDriftPath says whether a path the compare helper reported can be
 * joined with the Snapshot's folder: a clean relative path that stays
 * inside it. Go also asks for valid UTF-8, which a string decoded from
 * JSON always is.
 */
function validDriftPath(p: string): boolean {
  return (
    p !== "" &&
    p !== "." &&
    clean(p) === p &&
    !isAbs(p) &&
    p !== ".." &&
    !p.startsWith("../") &&
    !p.includes("\\")
  );
}

/**
 * shownScriptNames lists the generator scripts for trusted text. A name that
 * is not a plain word is replaced by a placeholder.
 */
function shownScriptNames(scripts: readonly GeneratorScript[]): string {
  return cutList(
    scripts.map((s) => shownWord(s.name, "script name")),
    5,
  ).join(", ");
}

// --- comparing ---

/** utf8ByteString is a text's UTF-8 encoding as a byte string. */
function utf8ByteString(s: string): string {
  return Buffer.from(s, "utf8").toString("latin1");
}

/**
 * Compared says how driftDiff compared two files: "values" for JSON and YAML
 * files that parse, as parsed values; "text" for every other file, line by
 * line with CRLF and LF alike; "bytes" for a file with a NUL byte, which is
 * binary.
 */
export type Compared = "values" | "text" | "bytes";

/**
 * driftDiff compares a committed file with what the generators left. When
 * both are named like JSON or YAML and parse, they are equal if
 * their parsed values are, and the diff shows both as JSON with sorted keys
 * and fixed indentation, so that formatting, key order and comments never hide
 * or add a line. Every other file is compared as text with CRLF and LF alike,
 * and the diff shows the lines without their carriage returns; a file with a
 * NUL byte is compared byte for byte. It returns the unified diff as a byte
 * string, whether the files differ, how they were compared and, for a YAML
 * file compared as text because its values met a cap, which cap (else null).
 * The turns end the comparison with the error of the Run's signal.
 */
export async function driftDiff(
  rel: string,
  committed: Uint8Array,
  generated: Uint8Array,
  turns: Turns,
): Promise<
  [diff: string, differs: boolean, compared: Compared, cut: YAMLCut | null]
> {
  const header = utf8ByteString(cleanForHeader(rel));
  const oldName = "a/" + header;
  const newName = "b/" + header;
  let cut: YAMLCut | null = null;
  const a = await parseValue(rel, committed, turns);
  if (a !== undefined && "value" in a) {
    const b = await parseValue(rel, generated, turns);
    if (b !== undefined && "value" in b) {
      if (jsonValuesEqual(a.value, b.value)) {
        return ["", false, "values", null];
      }
      return [
        unifiedDiff(
          oldName,
          newName,
          utf8ByteString(canonicalJSON(a.value)),
          utf8ByteString(canonicalJSON(b.value)),
        ),
        true,
        "values",
        null,
      ];
    }
    cut = b !== undefined ? b.cut : null;
  } else if (a !== undefined) {
    cut = a.cut;
  }
  if (committed.includes(0) || generated.includes(0)) {
    if (Buffer.from(committed).equals(generated)) {
      return ["", false, "bytes", cut];
    }
    return [
      `Binary files ${oldName} and ${newName} differ\n`,
      true,
      "bytes",
      cut,
    ];
  }
  const before = lineFeedsOnly(committed);
  const after = lineFeedsOnly(generated);
  if (before === after) {
    return ["", false, "text", cut];
  }
  return [unifiedDiff(oldName, newName, before, after), true, "text", cut];
}

/** lineFeedsOnly is a text as a byte string with CRLF line endings written as LF. */
function lineFeedsOnly(data: Uint8Array): string {
  return Buffer.from(data).toString("latin1").replaceAll("\r\n", "\n");
}

/**
 * parseValue reads a file as a value when it is named like JSON (`.json`,
 * `.jsonc`) and valid by the one reader of structured files, or named like
 * YAML, parses and fits the read of values. It returns undefined for every
 * other file, whatever its text.
 */
async function parseValue(
  rel: string,
  data: Uint8Array,
  turns: Turns,
): Promise<{ value: JSONValue } | { cut: YAMLCut } | undefined> {
  const kind = structuredKindOf(rel);
  if (kind === "yaml") {
    const text = structuredText(rel, data);
    if (text.kind !== "yaml" || text.yaml === null) {
      return undefined;
    }
    const got = await yamlAsJSON(text.yaml.docs, turns);
    if (got === undefined || "cut" in got) {
      return got;
    }
    return parseJSONValue(rel, got.json);
  }
  // Only a file that is named like JSON is compared as values; JSON text
  // under another name is text.
  return kind === "json" ? parseJSONValue(rel, data) : undefined;
}

/**
 * cleanForHeader keeps a path with a line break or another control
 * character from breaking the lines of a diff header.
 */
function cleanForHeader(p: string): string {
  let out = "";
  for (const ch of p) {
    const r = ch.codePointAt(0) ?? 0;
    out += r < 0x20 || r === 0x7f ? "?" : ch;
  }
  return out;
}

/** JSONNumber is a parsed JSON number that keeps its text (Go: json.Number). */
class JSONNumber {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

type JSONValue =
  null | boolean | string | JSONNumber | JSONValue[] | Map<string, JSONValue>;

/**
 * parseJSONValue parses a document that is one JSON value, with an optional
 * byte order mark. Numbers keep their text. A repeated key keeps its last
 * value. It returns undefined for anything else. The parse uses its own
 * stack, so deep nesting cannot overflow the call stack.
 */
function parseJSONValue(
  rel: string,
  data: Uint8Array,
): { value: JSONValue } | undefined {
  // The one function that says what is JSON decides (json_kind.ts): only
  // strict JSON is compared as values, comments make it text.
  const kind = jsonKind(rel, data);
  if (kind.kind !== "json") {
    return undefined;
  }
  data = kind.body;
  // data is one valid JSON value: what follows only needs to find its parts.
  type Frame =
    | { kind: "array"; items: JSONValue[] }
    | { kind: "object"; entries: Map<string, JSONValue>; key: string };
  const stack: Frame[] = [];
  let i = 0;
  const skipSpace = () => {
    while (
      i < data.length &&
      (data[i] === 0x20 ||
        data[i] === 0x09 ||
        data[i] === 0x0a ||
        data[i] === 0x0d)
    ) {
      i++;
    }
  };
  const stringEnd = (start: number): number => {
    let j = start + 1;
    while (data[j] !== 0x22) {
      j += data[j] === 0x5c ? 2 : 1;
    }
    return j + 1;
  };
  for (;;) {
    skipSpace();
    let value: JSONValue;
    const c = data[i];
    if (c === 0x7b) {
      i++;
      skipSpace();
      if (data[i] === 0x7d) {
        i++;
        value = new Map();
      } else {
        const end = stringEnd(i);
        const key = unquote(data, i, end);
        i = end;
        skipSpace();
        i++; // the colon
        stack.push({ kind: "object", entries: new Map(), key });
        continue;
      }
    } else if (c === 0x5b) {
      i++;
      skipSpace();
      if (data[i] === 0x5d) {
        i++;
        value = [];
      } else {
        stack.push({ kind: "array", items: [] });
        continue;
      }
    } else if (c === 0x22) {
      const end = stringEnd(i);
      value = unquote(data, i, end);
      i = end;
    } else if (c === 0x74) {
      i += 4;
      value = true;
    } else if (c === 0x66) {
      i += 5;
      value = false;
    } else if (c === 0x6e) {
      i += 4;
      value = null;
    } else {
      const start = i;
      while (i < data.length && isNumberByte(data[i] ?? 0)) {
        i++;
      }
      value = new JSONNumber(
        Buffer.from(data.subarray(start, i)).toString("latin1"),
      );
    }
    // Hand the value to its container, closing every container it ends.
    for (;;) {
      const top = stack.at(-1);
      if (top === undefined) {
        return { value };
      }
      if (top.kind === "array") {
        top.items.push(value);
      } else {
        top.entries.delete(top.key);
        top.entries.set(top.key, value);
      }
      skipSpace();
      if (data[i] === 0x2c) {
        i++;
        if (top.kind === "object") {
          skipSpace();
          const end = stringEnd(i);
          top.key = unquote(data, i, end);
          i = end;
          skipSpace();
          i++; // the colon
        }
        break;
      }
      i++; // the closing bracket or brace
      stack.pop();
      value = top.kind === "array" ? top.items : top.entries;
    }
  }
}

/** isNumberByte says whether c can be part of a JSON number. */
function isNumberByte(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) ||
    c === 0x2d ||
    c === 0x2b ||
    c === 0x2e ||
    c === 0x65 ||
    c === 0x45
  );
}

/**
 * jsonValuesEqual compares parsed values: objects by key and never by order,
 * arrays by order, numbers by value.
 */
function jsonValuesEqual(a: JSONValue, b: JSONValue): boolean {
  const pending: [JSONValue, JSONValue][] = [[a, b]];
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [x, y] = pair;
    if (x instanceof Map) {
      if (!(y instanceof Map) || x.size !== y.size) return false;
      for (const [k, xv] of x) {
        if (!y.has(k)) return false;
        pending.push([xv, y.get(k) ?? null]);
      }
    } else if (Array.isArray(x)) {
      if (!Array.isArray(y) || x.length !== y.length) return false;
      x.forEach((xv, i) => pending.push([xv, y[i] ?? null]));
    } else if (x instanceof JSONNumber) {
      if (!(y instanceof JSONNumber) || !numbersEqual(x.text, y.text)) {
        return false;
      }
    } else if (x !== y) {
      return false;
    }
  }
  return true;
}

/**
 * numbersEqual compares two JSON numbers by value, so that 1 and 1.0 are
 * equal and integers beyond what a float holds still compare exactly. A
 * number with an exponent, or a very long one, is compared as a float: an
 * exponent could ask for an exact value of unbounded size.
 */
function numbersEqual(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  const maxExact = 64;
  if (a.length <= maxExact && b.length <= maxExact && !/[eE]/.test(a + b)) {
    return exactDecimal(a) === exactDecimal(b);
  }
  const x = Number(a);
  const y = Number(b);
  // Go's Float64 fails for a value out of range.
  return Number.isFinite(x) && Number.isFinite(y) && x === y;
}

/**
 * exactDecimal is the canonical text of a JSON number without an exponent:
 * no leading zeros, no trailing fraction zeros, no sign for zero.
 */
function exactDecimal(n: string): string {
  const negative = n.startsWith("-");
  const [intPart = "", frac = ""] = (negative ? n.slice(1) : n).split(".");
  const i = intPart.replace(/^0+/, "");
  const f = trimRight(frac, "0");
  if (i === "" && f === "") {
    return "0";
  }
  return (
    (negative ? "-" : "") + (i === "" ? "0" : i) + (f === "" ? "" : "." + f)
  );
}

/**
 * canonicalJSON writes a parsed value with sorted keys and two-space
 * indentation, the numbers as they were written, HTML characters unescaped,
 * and a final line feed (Go: json.Encoder with SetIndent).
 */
function canonicalJSON(v: JSONValue): string {
  const parts: string[] = [];
  // Work items: a value at an indentation level, or a literal text.
  const work: (string | { v: JSONValue; indent: string })[] = [
    { v, indent: "" },
  ];
  for (let item = work.pop(); item !== undefined; item = work.pop()) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const { v: x, indent } = item;
    const inner = indent + "  ";
    if (x instanceof Map) {
      if (x.size === 0) {
        parts.push("{}");
        continue;
      }
      const keys = [...x.keys()].sort(compareBytes);
      const next: (string | { v: JSONValue; indent: string })[] = ["{"];
      keys.forEach((k, i) => {
        next.push(
          (i === 0 ? "\n" : ",\n") + inner + quoteJSONString(k, false) + ": ",
          { v: x.get(k) ?? null, indent: inner },
        );
      });
      next.push("\n" + indent + "}");
      appendAll(work, next.reverse());
    } else if (Array.isArray(x)) {
      if (x.length === 0) {
        parts.push("[]");
        continue;
      }
      const next: (string | { v: JSONValue; indent: string })[] = ["["];
      x.forEach((e, i) => {
        next.push(i === 0 ? "\n" + inner : ",\n" + inner, {
          v: e,
          indent: inner,
        });
      });
      next.push("\n" + indent + "]");
      appendAll(work, next.reverse());
    } else if (x instanceof JSONNumber) {
      parts.push(x.text);
    } else if (typeof x === "string") {
      parts.push(quoteJSONString(x, false));
    } else {
      parts.push(x === null ? "null" : x ? "true" : "false");
    }
  }
  return parts.join("") + "\n";
}

// --- artifacts and Findings ---

/**
 * driftDiffArtifact is the diff of one file as an artifact. Its path is made
 * of a hash of the file's path and a cleaned-up file name, so that no
 * project text with odd characters reaches the report folder's layout and
 * two files with the same name never share a path. The ID is a key that the
 * engine replaces and the Finding's Evidence refers to. diff is a byte
 * string.
 */
export function driftDiffArtifact(
  redactor: Redactor,
  contextID: string,
  rel: string,
  diff: string,
  used: Set<string>,
): Artifact {
  const hash = createHash("sha256").update(rel, "utf8").digest("hex");
  let name = base(rel).replace(/[^A-Za-z0-9._-]+/g, "_");
  if (name.length > 60) {
    name = name.slice(0, 60);
  }
  let n = 8;
  while (used.has(hash.slice(0, n)) && n < hash.length) {
    n++;
  }
  const key = hash.slice(0, n);
  used.add(key);
  const [content, truncated] = capDiff(redactedByteString(redactor, diff));
  return newArtifact({
    id: "diff-" + key,
    path: `artifacts/${schemaDriftID}/${contextID}/${key}-${name}.diff`,
    media_type: "text/x-diff",
    content: Buffer.from(content, "latin1"),
    truncated,
  });
}

/**
 * capDiff cuts a diff over driftDiffCap at a line and ends it with a note,
 * so that the result, note included, stays within the cap.
 */
function capDiff(diff: string): [string, boolean] {
  if (diff.length <= driftDiffCap) {
    return [diff, false];
  }
  const note = "\\ [the diff was cut at 256 KiB]\n";
  let cut = driftDiffCap - note.length;
  const i = diff.lastIndexOf("\n", cut - 1);
  if (i >= 0) {
    cut = i + 1;
  }
  return [diff.slice(0, cut) + note, true];
}

/** driftContinues ends the Evidence of a diff that goes on in its artifact. */
export const driftContinues = "\n[the diff continues in the artifact]\n";

/**
 * driftEvidence is the diff as untrusted Evidence: the start of it as text,
 * the whole of it behind the artifact. The cut is marked in the text and not
 * by an original size, because redaction can change the artifact's size
 * before the Report is finished, and the Report's validation compares the
 * two.
 */
export function driftEvidence(redactor: Redactor, a: Artifact): Evidence {
  let text = Buffer.from(a.content ?? new Uint8Array()).toString("latin1");
  if (text.length > MaxEvidenceBytes) {
    text =
      redactedCutByteString(
        redactor,
        text,
        MaxEvidenceBytes - driftContinues.length,
      ) + driftContinues;
  }
  const ev = untrusted(
    "diff",
    goString(Buffer.from(text, "latin1")),
    schemaDriftID,
  );
  ev.artifact_id = a.id;
  return ev;
}

/**
 * driftFinding is a confirmed warning at a file of the project. The key
 * tells apart Findings of one rule at one file.
 */
function driftFinding(
  input: Input,
  rule: string,
  rel: string,
  key: string,
): Finding {
  return newFinding({
    check_id: schemaDriftID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(schemaDriftID, rule, rel, key),
    kind: KindDefect,
    severity: SeverityWarning,
    confidence: ConfidenceConfirmed,
    locations: [input.location("primary", rel, 0, 0)],
    reproduction: input.reproduction(schemaDriftID),
    limitations: [],
  });
}

/** comparedSentence says which comparison found the difference, in fixed words. */
const comparedSentence: Record<Compared, string> = {
  values:
    "The two files were compared as parsed values (JSON and YAML files are), so formatting and key order are not the cause. The unified diff of the values, written as JSON with sorted keys, is in the Evidence.",
  text: "The two files were compared as text, with CRLF and LF line endings treated alike, so line endings are not the cause. The unified diff is in the Evidence.",
  bytes:
    "The two files were compared byte for byte, because they are binary. The Evidence says that they differ.",
};

function driftChangedFinding(
  input: Input,
  rel: string,
  scripts: string,
  diff: Artifact,
  compared: Compared,
): Finding {
  const f = driftFinding(input, ruleDriftChanged, rel, "");
  f.title = "Committed file differs from what its generator produces";
  f.message = `Running the generator script(s) ${scripts} of this package in a separate copy changes the content of ${shownPath(rel)}, so the committed file was not regenerated after its source changed. ${comparedSentence[compared]}`;
  f.evidence = [driftEvidence(input.redactor, diff)];
  return f;
}

/** packageManifest is the project path of the package.json that names the generators. */
function packageManifest(input: Input): string {
  return join(input.context.package?.path ?? ".", "package.json");
}

function driftCreatedFinding(
  input: Input,
  rel: string,
  scripts: string,
): Finding {
  // The file is not in the project, so the location is the package.json
  // that names the generators, and the file's own path is Evidence.
  const f = driftFinding(input, ruleDriftCreated, packageManifest(input), rel);
  f.kind = KindHint;
  f.severity = SeverityNote;
  f.title = "Generator creates a file that is not committed";
  f.message = `Running the generator script(s) ${scripts} of this package in a separate copy creates ${shownPath(rel)}, which is not among the project's files. Commit it, or let the project ignore it.`;
  f.evidence = [untrusted("created_file", rel, schemaDriftID)];
  return f;
}

function driftFailedFinding(input: Input, fl: DriftFailure): Finding {
  const f = driftFinding(
    input,
    ruleDriftFailed,
    packageManifest(input),
    fl.script.name,
  );
  f.title = "Generator script failed";
  const how = fl.oom
    ? "ran out of memory"
    : `exited with code ${String(fl.exitCode)}`;
  f.message = `The generator script ${shownWord(fl.script.name, "script name")} ${how}, so its files could not be compared with the committed ones. The Run gives its generators no network and no credentials, which is a likely cause. The last 4 KiB of its output is in the Evidence.`;
  f.evidence = [
    untrusted(
      "tool_output",
      redactedLastBytes(input.redactor, goString(fl.output), driftOutputTail),
      "node",
    ),
  ];
  return f;
}
