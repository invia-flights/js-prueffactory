// The one function that says what kind of JSON a file is (spec 25, ticket 03,
// finding P14). Four readers used to decide it alone and disagreed about a
// byte order mark and about comments. jsonKind answers three questions for a
// path and its bytes:
//
//   - is it JSON: `kind` is "json" for strict JSON, "jsonc" for text that is
//     JSON once its comments are removed, "none" for anything else;
//   - may it hold comments: `allows` is what the reader of a file of this name
//     accepts beyond strict JSON (json_comments.ts, spec 18), and `parses`
//     says the text is valid for that;
//   - does it start with a byte order mark: `hadBOM`, and `body` is the text
//     without the mark, which every reader works on.
//
// The target index, the parse of artifacts.structured, the targets of api.lint
// and schema.compile and the comparison of schema.drift all read these
// answers (structured_file.ts, structured_parse.ts, schema_drift_results.ts).
// The helpers that run in containers (internal/checks/js) cannot import this
// module and remove the mark themselves.
import { stripJSONC } from "../discovery/jsonc.ts";
import { checkValid, type SyntaxError } from "../gocompat/unmarshal.ts";
import {
  hasTopLevelCompilerOptions,
  type JSONAllows,
  jsonFileEntryOf,
} from "./json_comments.ts";

/**
 * withoutBOM returns the bytes after a UTF-8 byte order mark, or data itself
 * when it begins with none. Every reader of a JSON or YAML file starts here.
 */
export function withoutBOM(data: Uint8Array): Uint8Array {
  return data.length >= 3 &&
    data[0] === 0xef &&
    data[1] === 0xbb &&
    data[2] === 0xbf
    ? data.subarray(3)
    : data;
}

/** JSONKindName says whether a text is strict JSON, JSON once its comments are removed, or neither. */
export type JSONKindName = "json" | "jsonc" | "none";

/** JSONKind is what jsonKind says about one file. */
export interface JSONKind {
  /** body is the text without a byte order mark. */
  body: Uint8Array;
  /** hadBOM says the file began with a byte order mark. */
  hadBOM: boolean;
  /** kind says what the text is, whatever the name of the file. */
  kind: JSONKindName;
  /**
   * allows is what a reader of a file with this name accepts beyond strict
   * JSON. A file no entry of the table names is strict, unless its top level
   * is `compilerOptions`: TypeScript reads such a file with comments and
   * trailing commas whatever its name.
   */
  allows: JSONAllows;
  /** parses says the text is valid for what allows says. */
  parses: boolean;
  /** error is the first syntax error of the text read as allows says, or undefined when parses. */
  error: SyntaxError | undefined;
}

/**
 * jsonKind answers the three questions for the file rel with the bytes data.
 * The name matters for what the file may hold (`.jsonc`, `.mocharc.json`,
 * `tsconfig.json`), never for whether the text is JSON.
 */
export function jsonKind(rel: string, data: Uint8Array): JSONKind {
  const body = withoutBOM(data);
  const hadBOM = body !== data;
  const strictError = checkValid(body);
  const commentError =
    strictError === undefined ? undefined : checkValid(stripJSONC(body, false));
  let kind: JSONKindName = "none";
  if (strictError === undefined) {
    kind = "json";
  } else if (commentError === undefined) {
    kind = "jsonc";
  }
  const entry = jsonFileEntryOf(rel);
  let allows: JSONAllows = entry?.allows ?? "strict";
  let error: SyntaxError | undefined;
  switch (allows) {
    case "strict":
      error = strictError;
      break;
    case "commentsOnly":
      error = commentError;
      break;
    case "commentsAndTrailingCommas":
      error =
        strictError === undefined
          ? undefined
          : checkValid(stripJSONC(body, true));
      break;
  }
  if (
    error !== undefined &&
    entry === null &&
    hasTopLevelCompilerOptions(body)
  ) {
    allows = "commentsAndTrailingCommas";
    error = undefined;
  }
  return { body, hadBOM, kind, allows, parses: error === undefined, error };
}
