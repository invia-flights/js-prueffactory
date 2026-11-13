// The native parse of one JSON or YAML file for artifacts.structured (Go:
// artifacts_structured.go): the verdict of the parser with the line and column
// of its first error. The target index (target_index.ts) runs it once per file
// and every Check that asks whether a file parses reads that one answer.
import { stripJSONC } from "../discovery/jsonc.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { ext } from "../gocompat/path.ts";
import { atoiClamped } from "../gocompat/strconv.ts";
import { checkValid } from "../gocompat/unmarshal.ts";
import {
  hasTopLevelCompilerOptions,
  isToolConfigFile,
  type JSONAllows,
  jsonFileEntryOf,
} from "./json_comments.ts";
import { decodeRune } from "../gocompat/utf8.ts";
import { ruleJSONWithComments, ruleTemplatedYAML } from "./names.ts";
import { errorLineHoldsMarker } from "./templated_yaml.ts";
import * as yaml from "../yamlv3/yaml.ts";

export const ruleInvalidJSON = "invalid-json";
export const ruleInvalidYAML = "invalid-yaml";
export { ruleJSONWithComments, ruleTemplatedYAML };

/**
 * ParseError is where and why a file does not parse. A zero line or column
 * means the parser does not say.
 */
export interface ParseError {
  rule: string;
  line: number;
  column: number;
  message: string;
  /**
   * trailingComma is set when the file may hold comments, but not trailing
   * commas, and a trailing comma is what makes it fail.
   */
  trailingComma?: true;
}

/** StructuredKind is how a file is parsed. */
export type StructuredKind = "none" | "json" | "yaml";

export function structuredKindOf(rel: string): StructuredKind {
  switch (ext(rel)) {
    // Spec 18, P2: .jsonc announces comments; the table reads the file.
    case ".json":
    case ".jsonc":
      return "json";
    case ".yaml":
    case ".yml":
      return "yaml";
  }
  return "none";
}

/** parseStructured parses one file, returning null when it is valid. */
export function parseStructured(
  rel: string,
  data: Uint8Array,
): ParseError | null {
  if (structuredKindOf(rel) === "yaml") {
    return parseYAML(data);
  }
  return parseJSON(rel, data);
}

/**
 * yamlLine is Go's `line (\d+):\s*` with RE2's \d and \s. It runs in linear
 * time: a match can only start at the literal "line ", and the digits and
 * the white space after it are each scanned once per start.
 */
const yamlLine = /line ([0-9]+):[\t\n\f\r ]*/;
const yamlLineAll = /line [0-9]+:[\t\n\f\r ]*/g;

/**
 * parseYAML reads every document of the file into yaml.Node values, which
 * accepts any tag, including unknown ones such as !reference. The parser
 * names the line of an error but not the column.
 */
function parseYAML(data: Uint8Array): ParseError | null {
  return decodeYAMLDocuments(data).error;
}

/**
 * decodeYAMLDocuments reads the documents of a YAML stream up to the first
 * that does not parse, and says why that one does not, or null when the whole
 * stream parses. Decoding into nodes never expands aliases, so a file full of
 * them costs no more than its size.
 */
export function decodeYAMLDocuments(data: Uint8Array): {
  docs: yaml.Node[];
  error: ParseError | null;
} {
  const dec = new yaml.Decoder(data);
  const docs: yaml.Node[] = [];
  for (;;) {
    let doc: yaml.Node | null;
    try {
      doc = dec.decode();
    } catch (err) {
      if (!(err instanceof yaml.YAMLError)) {
        // Go recovers a panic of the parser.
        return {
          docs,
          error: {
            rule: ruleInvalidYAML,
            line: 0,
            column: 0,
            message: "the YAML parser failed: " + errorMessage(err),
          },
        };
      }
      return {
        docs,
        error: yamlParseError(
          data,
          err.message,
          err.onFirstLine,
          err.problemLine,
        ),
      };
    }
    if (doc === null) {
      return { docs, error: null };
    }
    docs.push(doc);
  }
}

/**
 * yamlParseError is the ParseError of an error text of the YAML parser.
 * onFirstLine says the parser put the error on the first line of the file
 * but the text names no line (go-yaml counts lines from zero and leaves a
 * zero out): the error then has line 1 (spec 18, P3).
 *
 * An error whose line holds a template marker (`{%` or an unquoted `{{`) has
 * the rule templated-yaml instead (spec 19, P16). The line that is looked at
 * is the one where the parser stopped (problemLine, when it knows it), which
 * for many errors is one line below the line the message names.
 */
export function yamlParseError(
  data: Uint8Array,
  text: string,
  onFirstLine = false,
  problemLine = 0,
): ParseError {
  let msg = text.startsWith("yaml: ") ? text.slice("yaml: ".length) : text;
  let line = 0;
  let column = 0;
  const m = yamlLine.exec(msg);
  if (m !== null) {
    line = atoiClamped(m[1] ?? "0");
    msg = msg.replace(yamlLineAll, "");
  } else if (onFirstLine) {
    line = 1;
  } else if (msg.includes("control characters are not allowed")) {
    // The reader of the parser does not say where. A UTF-8 text that was
    // once read as Windows-1252 leaves U+009D and the like in it.
    const [off, r] = firstDisallowedYAMLChar(data);
    if (off >= 0) {
      [line, column] = lineAndColumn(data, off);
      msg = `${msg} (U+${r.toString(16).toUpperCase().padStart(4, "0")})`;
    }
  }
  const markerLine = problemLine > 0 ? problemLine : line;
  const rule =
    markerLine > 0 && errorLineHoldsMarker(data, markerLine)
      ? ruleTemplatedYAML
      : ruleInvalidYAML;
  return { rule, line, column, message: msg };
}

/**
 * firstDisallowedYAMLChar returns the byte offset and the code point of the
 * first character that YAML does not allow in a stream: a control character
 * other than tab, line feed, carriage return and NEL, and U+FFFE and U+FFFF.
 * The offset is -1 when there is none. Invalid UTF-8 counts as U+FFFD.
 */
function firstDisallowedYAMLChar(data: Uint8Array): [number, number] {
  for (let i = 0; i < data.length;) {
    const [r, size] = decodeRune(data, i);
    const allowed = r === 0x09 || r === 0x0a || r === 0x0d || r === 0x85;
    if (
      !allowed &&
      (r < 0x20 || (r >= 0x7f && r < 0xa0) || r === 0xfffe || r === 0xffff)
    ) {
      return [i, r];
    }
    i += size;
  }
  return [-1, 0];
}

/**
 * withoutBOM returns the bytes after a UTF-8 byte order mark, or data itself
 * when it begins with none. Every reader of a JSON or YAML file starts here
 * (see structured_file.ts).
 */
export function withoutBOM(data: Uint8Array): Uint8Array {
  return data.length >= 3 &&
    data[0] === 0xef &&
    data[1] === 0xbb &&
    data[2] === 0xbf
    ? data.subarray(3)
    : data;
}

/**
 * parseJSON checks a document with encoding/json and turns its byte offset
 * into a line and a column counted in characters.
 */
function parseJSON(rel: string, data: Uint8Array): ParseError | null {
  data = withoutBOM(data);
  const entry = jsonFileEntryOf(rel);
  const allows = entry?.allows ?? "strict";
  const err = checkValid(withoutExtras(data, allows));
  if (err === undefined) {
    return null;
  }
  // A file no entry names may still be a TypeScript configuration file under
  // another name: the table reads that from its content, and only when the
  // file does not parse as strict JSON.
  if (entry === null && hasTopLevelCompilerOptions(data)) {
    return null;
  }
  // The config file of a tool the table does not know: the file is valid JSON
  // once its comments are removed, and the tool does not know whether the
  // reader of that tool accepts them. A trailing comma still fails it.
  if (
    entry === null &&
    isToolConfigFile(rel) &&
    checkValid(stripJSONC(data, false)) === undefined
  ) {
    return commentsWarning(data);
  }
  let offset = data.length;
  if (
    err.offset > 0 &&
    err.offset <= data.length &&
    err.message !== "unexpected end of JSON input"
  ) {
    // Offset counts the bytes read, including the offending one.
    offset = err.offset - 1;
  }
  const [line, column] = lineAndColumn(data, offset);
  const perr: ParseError = {
    rule: ruleInvalidJSON,
    line,
    column,
    message: err.message,
  };
  if (
    allows === "commentsOnly" &&
    checkValid(withoutExtras(data, "commentsAndTrailingCommas")) === undefined
  ) {
    perr.trailingComma = true;
  }
  return perr;
}

/** commentsWarning is the ParseError of a file that holds comments, at the first of them. */
function commentsWarning(data: Uint8Array): ParseError {
  const err = checkValid(data);
  const offset =
    err !== undefined && err.offset > 0 && err.offset <= data.length
      ? err.offset - 1
      : 0;
  const [line, column] = lineAndColumn(data, offset);
  return {
    rule: ruleJSONWithComments,
    line,
    column,
    message: err?.message ?? "",
  };
}

/** withoutExtras blanks what the file may hold beyond strict JSON. */
function withoutExtras(data: Uint8Array, allows: JSONAllows): Uint8Array {
  return allows === "strict"
    ? data
    : stripJSONC(data, allows === "commentsAndTrailingCommas");
}

/**
 * lineAndColumn returns the 1-based line and character column of a byte
 * offset. Each byte of invalid UTF-8 counts as one character, as in Go's
 * utf8.RuneCount.
 */
export function lineAndColumn(
  data: Uint8Array,
  offset: number,
): [line: number, column: number] {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < data.length; i++) {
    if (data[i] === 0x0a) {
      line++;
      lineStart = i + 1;
    }
  }
  const head = data.subarray(0, Math.min(offset, data.length));
  let runes = 0;
  for (let i = lineStart; i < head.length; runes++) {
    i += decodeRune(head, i)[1];
  }
  return [line, runes + 1];
}
