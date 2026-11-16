// The one decoder of `eslint --format json`: a list of files, each with its
// path and its messages. lint.existing reads the result of the project's own
// ESLint with it and lint.typed reads the result of the toolset's ESLint with
// it, so a new shape of ESLint's output is handled here and nowhere else. The
// combined run (lint.correctness and the Checks that read it) does not decode
// this document: its helper runs ESLint through the API inside the container
// and prints a document of its own (eslint_exec.ts).
import { errorMessage } from "../gocompat/errors.ts";
import { type GoSlice, type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import {
  requireShape,
  type Shape,
  shape,
  UnreadableOutput,
} from "./tool_output.ts";

/** ESLintJSONMessage is one message of one file, as ESLint prints it. */
export interface ESLintJSONMessage {
  /** ruleId is null for a message of the configuration or a parse error. */
  ruleId: string | null;
  /** severity is 1 for a warning and 2 for an error; 0 when the output has none. */
  severity: bigint;
  message: string;
  line: bigint;
  column: bigint;
  /** fatal marks a parse error, which has no rule. */
  fatal: boolean;
}

/** ESLintJSONFile is one file of the output with the messages ESLint reports. */
export interface ESLintJSONFile {
  /** filePath is the absolute path ESLint printed. */
  filePath: string;
  messages: ESLintJSONMessage[];
}

/** ESLintJSONOptions says what the reading Check needs of a message. */
export interface ESLintJSONOptions {
  /**
   * requireSeverity makes output whose messages have no severity unreadable.
   * The Check that turns each message into a Finding of a level needs it; the
   * Check that treats every message alike does not.
   */
  requireSeverity: boolean;
}

const str: Schema = { kind: "string" };
const int: Schema = { kind: "int" };
const bool: Schema = { kind: "bool" };

const messageType =
  'struct { RuleID *string "json:\\"ruleId\\""; Severity int "json:\\"severity\\""; Message string "json:\\"message\\""; Line int "json:\\"line\\""; Column int "json:\\"column\\""; Fatal bool "json:\\"fatal\\"" }';
const fileType = `struct { FilePath string "json:\\"filePath\\""; Messages []${messageType} "json:\\"messages\\"" }`;

const outputSchema: Schema = {
  kind: "slice",
  type: "[]" + fileType,
  elem: {
    kind: "struct",
    type: fileType,
    fields: [
      { name: "filePath", schema: str },
      {
        name: "messages",
        schema: {
          kind: "slice",
          type: "[]" + messageType,
          elem: {
            kind: "struct",
            type: messageType,
            fields: [
              { name: "ruleId", schema: { kind: "pointer", elem: str } },
              { name: "severity", schema: int },
              { name: "message", schema: str },
              { name: "line", schema: int },
              { name: "column", schema: int },
              { name: "fatal", schema: bool },
            ],
          },
        },
      },
    ],
  },
};

/**
 * outputShape is the JSON that `eslint --format json` documents: a list of
 * files, each with its path and its messages. ruleId, line, column and fatal
 * may be missing (a message of the configuration has no rule).
 */
function outputShape(options: ESLintJSONOptions): Shape {
  const optional: Record<string, Shape> = {
    ruleId: shape.nullable(shape.string),
    line: shape.number,
    column: shape.number,
    fatal: shape.boolean,
  };
  const required: Record<string, Shape> = { message: shape.string };
  if (options.requireSeverity) {
    required.severity = shape.number;
  } else {
    optional.severity = shape.number;
  }
  return shape.array(
    shape.object(
      {
        filePath: shape.string,
        messages: shape.array(shape.object(required, optional)),
      },
      {},
    ),
  );
}

/**
 * decodeESLintJSON reads the output of `eslint --format json`. Messages the
 * project's own directives suppressed are listed apart by ESLint and are no
 * messages. It throws UnreadableOutput for output that is no such list: not
 * JSON (a line before the document included), or JSON of another shape, which
 * must never read as a clean project.
 */
export function decodeESLintJSON(
  out: Uint8Array,
  options: ESLintJSONOptions,
): ESLintJSONFile[] {
  let files: { filePath: string; messages: GoSlice | null }[];
  try {
    files = ((unmarshal(out, outputSchema) as GoSlice | null)?.items() ??
      []) as typeof files;
    // The lenient decode above accepts any list of objects, and a list of
    // another shape reads as files without messages: a clean project that
    // nobody checked. The documented shape is required as well.
    requireShape("ESLint", out, outputShape(options));
  } catch (err) {
    if (err instanceof UnreadableOutput) {
      throw err;
    }
    throw new UnreadableOutput(
      `ESLint printed no JSON report: ${errorMessage(err)}`,
      "it is not the JSON list of files that ESLint documents",
      { cause: err },
    );
  }
  return files.map((f) => ({
    filePath: f.filePath,
    messages: (f.messages?.items() ?? []) as ESLintJSONMessage[],
  }));
}
