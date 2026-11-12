// The target index (spec 15, P10). Four Checks look for their targets among
// the YAML and JSON files of a project: schema.compile (files whose top-level
// `$schema` names a draft), api.lint (OpenAPI and Swagger files),
// repository.kubernetes (plain manifests) and artifacts.structured (every
// file, to see whether it parses). Each of them used to read and parse every
// file itself, once to decide whether it applies and once more to run.
//
// The index answers all of them. It lives as long as one Run: the engine
// releases it when the Run ends, and list-checks when it has printed. The
// first question about a file reads it, with the read cap, and analyses it
// once: one parse of the text, the depth guard of document_depth.ts, and every
// fact below that a Check asks. The text is not kept. Of the parsed documents
// the index keeps those of Kubernetes manifests, which the Checks that
// look into deployment files read, and the JSON of a schema; everything else
// is a small answer.
//
// What counts as a target stays with each Check; the index only answers the
// questions the Checks put to it, and its answers are what each Check's own
// reader found before. The index is found through the Project (targetIndex):
// two Runs have two Projects and so two indexes, and a view of a Project that
// the engine makes for the test files shares the index of the Project.
import { join } from "node:path";

import type { Project } from "../discovery/discovery.ts";
import { errorMessage } from "../gocompat/errors.ts";
import {
  type Schema,
  unmarshal as unmarshalJSON,
} from "../gocompat/unmarshal.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { fragmentCopy } from "./api_fragments.ts";
import { jsonTooDeep, nodesTooDeep } from "./document_depth.ts";
import { jsonValue, marshalValue } from "./document_json.ts";
import { hasKubernetesDocument } from "./kubernetes_documents.ts";
import {
  errNotRegular,
  errTooLarge,
  maxProjectFileBytes,
  readCapped,
} from "./readcap.ts";
import { draftOf, maxSchemaBytes } from "./schema_drafts.ts";
import {
  decodeYAMLDocuments,
  type ParseError,
  parseStructured,
  structuredKindOf,
} from "./structured_parse.ts";

/** SchemaFacts say that a file is a JSON Schema of a known draft. */
export interface SchemaFacts {
  draft: string;
  /**
   * json is the schema as JSON, also for a YAML file. It is null for a
   * document that JSON cannot hold (Go's Marshal fails) and for one that
   * tooDeep says nests deeper than the depth guard allows.
   */
  json: Uint8Array | null;
  tooDeep: boolean;
}

/** OpenAPIFacts say that a file has a top-level `openapi` or `swagger` key. */
export interface OpenAPIFacts {
  /** remoteRef says the file has a `$ref` to an http or https URL. */
  remoteRef: boolean;
  /**
   * fragment is the copy that api.lint gives Redocly in place of a file of
   * OpenAPI 3.0 or Swagger 2.0 without `paths`, or null for any other file
   * (see api_fragments.ts).
   */
  fragment: Uint8Array | null;
}

/** ReadFacts are what the index knows about a file it read. */
export interface ReadFacts {
  kind: "read";
  /** size is the length of the file in bytes. */
  size: number;
  /** parseError is why the file does not parse, or null when it does. */
  parseError: ParseError | null;
  /** tooDeep says the file nests deeper than the depth guard allows. */
  tooDeep: boolean;
  /** openAPI is set for a file with a top-level `openapi` or `swagger` key. */
  openAPI: OpenAPIFacts | null;
  /** schema is set for a file that is a schema of a known draft, up to maxSchemaBytes. */
  schema: SchemaFacts | null;
  /**
   * manifestDocs are the documents of a YAML file that has a Kubernetes
   * document, as far as they parse, or null for any other file.
   */
  manifestDocs: yaml.Node[] | null;
}

/**
 * FileFacts is what the index says about one YAML or JSON file: the facts of
 * a file it read, or why it did not.
 */
export type FileFacts =
  | ReadFacts
  /** not_regular: a symbolic link, a folder, a pipe or a device. */
  | { kind: "not_regular" }
  /** too_large: a regular file over maxProjectFileBytes. */
  | { kind: "too_large" }
  /** unreadable: the system call failed; message is Go's text of the error. */
  | { kind: "unreadable"; message: string };

/** IndexObserver sees what the index does, for tests that count it. */
export interface IndexObserver {
  /** read is called when the index reads a file. */
  read(abs: string): void;
  /** analyse is called when the index analyses the text of a file it read. */
  analyse(abs: string): void;
}

let observer: IndexObserver | null = null;

/** observeTargetIndex sets, or with null removes, the observer of every index. */
export function observeTargetIndex(o: IndexObserver | null): void {
  observer = o;
}

// held counts the files that live indexes hold facts of.
let held = 0;

/**
 * heldFiles is how many files the indexes that were not released hold facts
 * of. It is zero when every Run has ended.
 */
export function heldFiles(): number {
  return held;
}

/** TargetIndex is the index of one project: its facts by project-relative path. */
export class TargetIndex {
  readonly root: string;
  readonly #files = new Map<string, FileFacts>();

  constructor(root: string) {
    this.root = root;
  }

  /**
   * file returns the facts of a YAML or JSON file of the project (a path
   * with the extension .json, .yaml or .yml), reading and analysing it at
   * the first call.
   */
  file(rel: string): FileFacts {
    const known = this.#files.get(rel);
    if (known !== undefined) {
      return known;
    }
    const facts = this.#analyse(rel);
    this.#files.set(rel, facts);
    held++;
    return facts;
  }

  /** release drops everything the index holds. */
  release(): void {
    held -= this.#files.size;
    this.#files.clear();
  }

  #analyse(rel: string): FileFacts {
    if (structuredKindOf(rel) === "none") {
      throw new Error(
        `the target index holds JSON and YAML files only: ${rel}`,
      );
    }
    const abs = join(this.root, rel);
    observer?.read(abs);
    let data: Uint8Array;
    try {
      data = readCapped(abs, maxProjectFileBytes);
    } catch (err) {
      if (err === errNotRegular) {
        return { kind: "not_regular" };
      }
      if (err === errTooLarge) {
        return { kind: "too_large" };
      }
      return { kind: "unreadable", message: errorMessage(err) };
    }
    observer?.analyse(abs);
    return structuredKindOf(rel) === "json"
      ? analyseJSON(rel, data)
      : analyseYAML(rel, data);
  }
}

// indexes holds the index of each Project. A view of a Project that the
// engine makes (withTestFiles) copies the key and so shares the index; a
// Project that is gone takes its index with it.
const indexes = new WeakMap<object, TargetIndex>();

/** targetIndex returns the index of the project, made at the first call. */
export function targetIndex(p: Project): TargetIndex {
  const key = (p as { runKey?: object }).runKey ?? p;
  let index = indexes.get(key);
  if (index === undefined) {
    index = new TargetIndex(p.root);
    indexes.set(key, index);
  }
  return index;
}

/**
 * releaseTargetIndex drops what the index of the project holds, at the end of
 * the Run. A later question starts a new index.
 */
export function releaseTargetIndex(p: Project): void {
  const key = (p as { runKey?: object }).runKey ?? p;
  indexes.get(key)?.release();
  indexes.delete(key);
}

// The patterns run on the bytes as Latin-1 text, so that every byte is one
// character and an ASCII pattern matches as Go's regexp does on bytes. Go's
// (?m)^ matches only after "\n", and its \s is ASCII white space without
// \v.
const yamlOpenAPIKey = /(?:^|(?<=\n))["']?(openapi|swagger)["']?[ \t]*:/;
const remoteRefPattern = /\$ref["']?[\t\n\f\r ]*:[\t\n\f\r ]*["']?https?:\/\//;

function latin1(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
    "latin1",
  );
}

const rawMap: Schema = {
  kind: "map",
  type: "map[string]json.RawMessage",
  elem: { kind: "raw" },
};

const anyValue: yaml.Schema = { kind: "any" };

function analyseJSON(rel: string, data: Uint8Array): ReadFacts {
  const tooDeep = jsonTooDeep(data);
  let top: Map<string, Uint8Array> | null | undefined;
  try {
    top = unmarshalJSON(data, rawMap) as Map<string, Uint8Array> | null;
  } catch {
    top = undefined;
  }
  const isOpenAPI =
    top instanceof Map && (top.has("openapi") || top.has("swagger"));
  return {
    kind: "read",
    size: data.length,
    parseError: parseStructured(rel, data),
    tooDeep,
    openAPI: isOpenAPI
      ? {
          remoteRef: remoteRefPattern.test(latin1(data)),
          fragment: tooDeep ? null : fragmentCopy(data),
        }
      : null,
    schema: top === undefined ? null : jsonSchema(top, data, tooDeep),
    manifestDocs: null,
  };
}

/** jsonSchema says whether a JSON object names a known draft in its `$schema`. */
function jsonSchema(
  top: Map<string, Uint8Array> | null,
  data: Uint8Array,
  tooDeep: boolean,
): SchemaFacts | null {
  if (data.length > maxSchemaBytes) {
    return null;
  }
  let uri: string;
  try {
    // Go unmarshals a missing key's nil RawMessage, which is an error.
    const raw = top?.get("$schema") ?? new Uint8Array();
    uri = unmarshalJSON(raw, { kind: "string" }) as string;
  } catch {
    return null;
  }
  const draft = draftOf(uri);
  if (draft === "") {
    return null;
  }
  return { draft, json: tooDeep ? null : data, tooDeep };
}

function analyseYAML(rel: string, data: Uint8Array): ReadFacts {
  const { docs, error } = decodeYAMLDocuments(data);
  const tooDeep = nodesTooDeep(docs);
  const text = latin1(data);
  const openAPI = yamlOpenAPIKey.test(text)
    ? {
        remoteRef: remoteRefPattern.test(text),
        fragment: tooDeep || error !== null ? null : fragmentCopy(data, docs),
      }
    : null;
  const manifest = hasKubernetesDocument(docs);
  return {
    kind: "read",
    size: data.length,
    parseError: error,
    tooDeep,
    openAPI,
    schema: data.length > maxSchemaBytes ? null : yamlSchema(docs),
    manifestDocs: manifest ? docs : null,
  };
}

/**
 * yamlSchema says whether the first document of a YAML file is a mapping
 * whose `$schema` names a known draft, and converts it to JSON if it does.
 */
function yamlSchema(docs: readonly yaml.Node[]): SchemaFacts | null {
  let v: unknown;
  try {
    v = yaml.unmarshalNode(docs[0] ?? null, anyValue);
  } catch {
    return null;
  }
  const uri = topLevelSchema(v);
  if (uri === undefined) {
    return null;
  }
  const draft = draftOf(uri);
  if (draft === "") {
    return null;
  }
  const top = jsonValue(v);
  if (top === undefined) {
    return { draft, json: null, tooDeep: true };
  }
  const json = marshalValue(top);
  return {
    draft,
    json: json === undefined ? null : Buffer.from(json, "utf8"),
    tooDeep: false,
  };
}

/**
 * topLevelSchema returns the string `$schema` of a decoded YAML mapping, with
 * the keys formatted as they are in the JSON the helper gets, or undefined
 * for any other document.
 */
function topLevelSchema(v: unknown): string | undefined {
  if (!(v instanceof Map)) {
    return undefined;
  }
  let uri: unknown;
  for (const [k, e] of v as Map<unknown, unknown>) {
    if ((v instanceof yaml.AnyMap ? yaml.sprint(k) : k) === "$schema") {
      uri = e;
    }
  }
  return typeof uri === "string" ? uri : undefined;
}
