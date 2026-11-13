// The one reader of a JSON or YAML candidate (spec 19, ticket 17, finding
// P14). Four places used to decide alone what such a file is, and they
// disagreed about a UTF-8 byte order mark: artifacts.structured accepted a
// file that begins with one, while the choice of the targets of api.lint and
// schema.compile and the reader of schema.drift each had their own rule.
//
// readStructuredBytes reads the file through the guarded reader with the size
// cap and says why a file was not read. structuredText takes the bytes,
// removes the byte order mark and says whether the text is JSON, JSON with
// comments, YAML or none of these. The target index (target_index.ts) runs
// both once per file for artifacts.structured, api.lint, schema.compile and
// repository.kubernetes; schema.drift compares committed and generated files
// through strictJSON. The helpers that run in containers remove the mark as
// well wherever they read JSON (internal/checks/js).
import { stripJSONC } from "../discovery/jsonc.ts";
import { readFailure } from "../gocompat/os.ts";
import { checkValid } from "../gocompat/unmarshal.ts";
import type * as yaml from "../yamlv3/yaml.ts";
import {
  errNotRegular,
  errTooLarge,
  maxProjectFileBytes,
  readCapped,
} from "./readcap.ts";
import {
  decodeYAMLDocuments,
  type ParseError,
  structuredKindOf,
  withoutBOM,
} from "./structured_parse.ts";

export { withoutBOM };

/**
 * TextKind says what a structured file holds: strict JSON, JSON that is valid
 * only once its comments are removed, YAML that parses, or none of these
 * (text that does not parse, and a file of another kind).
 */
export type TextKind = "json" | "jsonc" | "yaml" | "none";

/** StructuredText is the text of a JSON or YAML file as every Check reads it. */
export interface StructuredText {
  kind: TextKind;
  /** body is the text without a byte order mark; every reader works on it. */
  body: Uint8Array;
  /** hadBOM says the file began with a byte order mark. */
  hadBOM: boolean;
  /**
   * yaml is what the YAML decoder read of a file with a YAML name: its
   * documents up to the first that does not parse, and why that one does not.
   * It is null for any other file.
   */
  yaml: { docs: yaml.Node[]; error: ParseError | null } | null;
}

/**
 * strictJSON returns the text of data without a byte order mark when it is
 * one valid JSON value, and undefined otherwise.
 */
export function strictJSON(data: Uint8Array): Uint8Array | undefined {
  const body = withoutBOM(data);
  return checkValid(body) === undefined ? body : undefined;
}

/**
 * structuredText removes the byte order mark of a file with a name that
 * structuredKindOf knows (or any other name, which can only be JSON) and says
 * what its text is. A YAML file is decoded here, once; its documents are in
 * the answer.
 */
export function structuredText(rel: string, data: Uint8Array): StructuredText {
  const body = withoutBOM(data);
  const hadBOM = body !== data;
  if (structuredKindOf(rel) === "yaml") {
    const decoded = decodeYAMLDocuments(body);
    return {
      kind: decoded.error === null ? "yaml" : "none",
      body,
      hadBOM,
      yaml: decoded,
    };
  }
  let kind: TextKind = "none";
  if (checkValid(body) === undefined) {
    kind = "json";
  } else if (checkValid(stripJSONC(body, false)) === undefined) {
    kind = "jsonc";
  }
  return { kind, body, hadBOM, yaml: null };
}

/** NotRead is why the bytes of a file were not read. */
export type NotRead =
  /** not_regular: a symbolic link out of the Snapshot, a folder, a pipe or a device. */
  | { kind: "not_regular" }
  /** too_large: a regular file over the size cap. */
  | { kind: "too_large" }
  /** unreadable: the system call failed; message is why, without a path of the host. */
  | { kind: "unreadable"; message: string };

/**
 * readStructuredBytes reads a JSON or YAML candidate of the Snapshot as the
 * guarded reader allows, with the size cap of every native Check.
 */
export function readStructuredBytes(
  root: string,
  rel: string,
  cap: number = maxProjectFileBytes,
): Uint8Array | NotRead {
  try {
    return readCapped(root, rel, cap);
  } catch (err) {
    if (err === errNotRegular) {
      return { kind: "not_regular" };
    }
    if (err === errTooLarge) {
      return { kind: "too_large" };
    }
    return { kind: "unreadable", message: readFailure(err) };
  }
}
