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
// fact below that a Check asks. The text is not kept, and for every file the
// index keeps small answers only. What is large (the parsed documents of a
// Kubernetes manifest, which the Checks that look into deployment files
// read, the JSON of a schema and the copy of an OpenAPI fragment) it keeps up
// to retainBudgetBytes of source files in all, so that many large files do not
// add up to gigabytes. For a file beyond the budget the question that needs
// the large part reads and parses the file again.
//
// The index also keeps the interpreter that the shebang of a file names, for
// repository.shell, which asks it of every file of the project, and whether
// a file is a Dockerfile by its first instruction, for repository.dockerfile,
// which asks it of the files that have a Dockerfile name.
//
// The applicability functions of the Checks are synchronous and ask the index
// at once. scanTargets (target_scan.ts) asks it for every file first, in
// turns of the event loop, so that an interrupt gets through while a big
// project is scanned and the applicability functions find their answers.
//
// What counts as a target stays with each Check; the index only answers the
// questions the Checks put to it, and its answers are what each Check's own
// reader found before. The index is found through the Project (targetIndex):
// two Runs have two Projects and so two indexes, and a view of a Project that
// the engine makes for the test files shares the index of the Project.
import { join } from "node:path";

import type { Project } from "../discovery/discovery.ts";
import {
  type Schema,
  unmarshal as unmarshalJSON,
} from "../gocompat/unmarshal.ts";
import { strTag } from "../yamlv3/resolve.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { fragmentCopy } from "./api_fragments.ts";
import { jsonTooDeep, nodesTooDeep } from "./document_depth.ts";
import { jsonValue, marshalValue } from "./document_json.ts";
import { hasKubernetesDocument } from "./kubernetes_documents.ts";
import { jsonDescribesAPI, yamlDescribesAPI } from "./openapi_version.ts";
import {
  readStructuredBytes,
  structuredText,
  type StructuredText,
  type TextKind,
} from "./structured_file.ts";
import { type DockerfileHead, dockerfileHead } from "./dockerfile_head.ts";
import {
  draftOf,
  type Keyword,
  maxSchemaBytes,
  notExamined,
  type SchemaNotExamined,
} from "./schema_drafts.ts";
import { shebangInterpreter, shellOf } from "./shebang.ts";
import {
  type ParseError,
  parseStructured,
  structuredKindOf,
} from "./structured_parse.ts";

/** SchemaFacts say that a file is a JSON Schema of a known draft. */
export interface SchemaFacts {
  draft: string;
  /** tooDeep says the schema nests deeper than the depth guard allows. */
  tooDeep: boolean;
  /**
   * convertible says the schema can be given to Ajv as JSON (schemaJson): it
   * is neither too deep nor a document that JSON cannot hold (Go's Marshal
   * fails).
   */
  convertible: boolean;
}

/**
 * OpenAPIFacts say that a file describes an API: its root is a map and
 * `openapi` or `swagger` holds a version (openapi_version.ts).
 */
export interface OpenAPIFacts {
  /** remoteRef says the file has a `$ref` to an http or https URL. */
  remoteRef: boolean;
  /**
   * isFragment says that api.lint lints a copy of the file, see fragment and
   * api_fragments.ts.
   */
  isFragment: boolean;
}

/** ReadFacts are what the index knows about a file it read. */
export interface ReadFacts {
  kind: "read";
  /** size is the length of the file in bytes. */
  size: number;
  /** text is what the file holds, by the one reader (structured_file.ts). */
  text: TextKind;
  /** parseError is why the file does not parse, or null when it does. */
  parseError: ParseError | null;
  /** tooDeep says the file nests deeper than the depth guard allows. */
  tooDeep: boolean;
  /** openAPI is set for a file that describes an API. */
  openAPI: OpenAPIFacts | null;
  /** schema is set for a file that is a schema of a known draft, up to maxSchemaBytes. */
  schema: SchemaFacts | null;
  /**
   * unexamined says why a file that looks like a JSON Schema is no target
   * of schema.compile (spec 19, ticket 19), or null.
   */
  unexamined: SchemaNotExamined | null;
  /**
   * manifest says that a YAML file has a Kubernetes document; manifestDocs
   * has its documents.
   */
  manifest: boolean;
}

/**
 * Heavy is what the index keeps of a file besides its small facts: the parsed
 * documents of a Kubernetes manifest, the JSON of a schema and the copy of an
 * OpenAPI fragment. The index holds these only up to its budget of source
 * bytes; for a file beyond it, the next question reads and parses the file
 * again.
 */
interface Heavy {
  docs: yaml.Node[] | null;
  schemaJson: Uint8Array | null;
  fragment: Uint8Array | null;
}

/** noHeavy is a file with nothing worth keeping. */
const noHeavy: Heavy = { docs: null, schemaJson: null, fragment: null };

/**
 * retainBudgetBytes is how many bytes of source files the index keeps the
 * Heavy part of: parsed documents are many times the size of their text.
 */
export const retainBudgetBytes = 32 << 20;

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
  /** unreadable: the system call failed; message is why, without a path of the host. */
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
  readonly #heavy = new Map<string, Heavy>();
  readonly #interpreters = new Map<string, string>();
  readonly #dockerfiles = new Map<string, DockerfileHead>();
  readonly #budget: number;
  #retained = 0;

  constructor(root: string, budget: number = retainBudgetBytes) {
    this.root = root;
    this.#budget = budget;
  }

  /**
   * file returns the facts of a YAML or JSON file of the project (a path
   * with the extension .json, .jsonc, .yaml or .yml), reading and analysing it at
   * the first call.
   */
  file(rel: string): FileFacts {
    const known = this.#files.get(rel);
    if (known !== undefined) {
      return known;
    }
    const [facts, heavy] = this.#analyse(rel);
    this.#files.set(rel, facts);
    held++;
    if (
      facts.kind === "read" &&
      heavy !== noHeavy &&
      this.#retained + facts.size <= this.#budget
    ) {
      this.#heavy.set(rel, heavy);
      this.#retained += facts.size;
    }
    return facts;
  }

  /**
   * interpreter returns the interpreter the shebang of a file of the project
   * names, or "" (see shebangInterpreter), reading the first bytes of the file
   * at the first call. It is not limited to YAML and JSON files.
   */
  interpreter(rel: string): string {
    let name = this.#interpreters.get(rel);
    if (name === undefined) {
      name = shebangInterpreter(this.root, rel);
      this.#interpreters.set(rel, name);
    }
    return name;
  }

  /**
   * shebang returns the shell the shebang of a file of the project names, or
   * "" when it names none that ShellCheck reads (see shellOf).
   */
  shebang(rel: string): string {
    return shellOf(this.interpreter(rel));
  }

  /**
   * isDockerfile says whether the first instruction of a file of the project,
   * after comments, parser directives and ARG lines, is FROM (see
   * startsWithFrom), reading the first bytes of the file at the first call.
   */
  isDockerfile(rel: string): boolean {
    return this.dockerfileHead(rel) === "from";
  }

  /**
   * dockerfileHead says what the head of a file with a Dockerfile name says
   * (see dockerfileHead), reading it at the first call.
   */
  dockerfileHead(rel: string): DockerfileHead {
    let head = this.#dockerfiles.get(rel);
    if (head === undefined) {
      head = dockerfileHead(this.root, rel);
      this.#dockerfiles.set(rel, head);
    }
    return head;
  }

  /** manifestDocs returns the documents of a file whose facts say manifest. */
  manifestDocs(rel: string): yaml.Node[] {
    return this.#heavyOf(rel).docs ?? [];
  }

  /** schemaJson returns the JSON of a schema whose facts say convertible. */
  schemaJson(rel: string): Uint8Array {
    return this.#heavyOf(rel).schemaJson ?? new Uint8Array();
  }

  /** fragment returns the copy of a file whose facts say isFragment. */
  fragment(rel: string): Uint8Array | null {
    return this.#heavyOf(rel).fragment;
  }

  /** retainedBytes is the size of the source files whose Heavy part the index holds. */
  retainedBytes(): number {
    return this.#retained;
  }

  /** release drops everything the index holds. */
  release(): void {
    held -= this.#files.size;
    this.#files.clear();
    this.#heavy.clear();
    this.#interpreters.clear();
    this.#dockerfiles.clear();
    this.#retained = 0;
  }

  #heavyOf(rel: string): Heavy {
    this.file(rel);
    const kept = this.#heavy.get(rel);
    if (kept !== undefined) {
      return kept;
    }
    // Beyond the budget, or nothing to keep: read and parse the file again.
    return this.#analyse(rel)[1];
  }

  #analyse(rel: string): [FileFacts, Heavy] {
    if (structuredKindOf(rel) === "none") {
      throw new Error(
        `the target index holds JSON and YAML files only: ${rel}`,
      );
    }
    const abs = join(this.root, rel);
    observer?.read(abs);
    const data = readStructuredBytes(this.root, rel);
    if (!(data instanceof Uint8Array)) {
      return [data, noHeavy];
    }
    observer?.analyse(abs);
    const text = structuredText(rel, data);
    return split(
      structuredKindOf(rel) === "json"
        ? analyseJSON(rel, data.length, text)
        : analyseYAML(rel, data.length, text),
    );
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

// The pattern runs on the bytes as Latin-1 text, so that every byte is one
// character and an ASCII pattern matches as Go's regexp does on bytes. Go's
// \s is ASCII white space without \v.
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

interface RawSchema {
  draft: string;
  json: Uint8Array | null;
  tooDeep: boolean;
}

interface RawFacts {
  size: number;
  text: TextKind;
  parseError: ParseError | null;
  tooDeep: boolean;
  openAPI: { remoteRef: boolean; fragment: Uint8Array | null } | null;
  schema: RawSchema | null;
  unexamined: SchemaNotExamined | null;
  manifestDocs: yaml.Node[] | null;
}

/** split separates the small facts of a file from what is worth keeping only within a budget. */
function split(raw: RawFacts): [ReadFacts, Heavy] {
  const facts: ReadFacts = {
    kind: "read",
    size: raw.size,
    text: raw.text,
    parseError: raw.parseError,
    tooDeep: raw.tooDeep,
    openAPI:
      raw.openAPI === null
        ? null
        : {
            remoteRef: raw.openAPI.remoteRef,
            isFragment: raw.openAPI.fragment !== null,
          },
    schema:
      raw.schema === null
        ? null
        : {
            draft: raw.schema.draft,
            tooDeep: raw.schema.tooDeep,
            convertible: raw.schema.json !== null,
          },
    unexamined: raw.unexamined,
    manifest: raw.manifestDocs !== null,
  };
  const heavy: Heavy = {
    docs: raw.manifestDocs,
    schemaJson: raw.schema?.json ?? null,
    fragment: raw.openAPI?.fragment ?? null,
  };
  const empty =
    heavy.docs === null && heavy.schemaJson === null && heavy.fragment === null;
  return [facts, empty ? noHeavy : heavy];
}

function analyseJSON(
  rel: string,
  size: number,
  text: StructuredText,
): RawFacts {
  const data = text.body;
  const tooDeep = jsonTooDeep(data);
  let top: Map<string, Uint8Array> | null | undefined;
  try {
    top = unmarshalJSON(data, rawMap) as Map<string, Uint8Array> | null;
  } catch {
    top = undefined;
  }
  const isOpenAPI = top instanceof Map && jsonDescribesAPI(top);
  return {
    size,
    text: text.kind,
    // Strict JSON parses for every reader; the others decide by their table.
    parseError: text.kind === "json" ? null : parseStructured(rel, data),
    tooDeep,
    openAPI: isOpenAPI
      ? {
          remoteRef: remoteRefPattern.test(latin1(data)),
          fragment: tooDeep ? null : fragmentCopy(data),
        }
      : null,
    schema: top === undefined ? null : jsonSchema(top, data, tooDeep),
    unexamined: notExamined(rel, size, jsonKeyword(top)),
    manifestDocs: null,
  };
}

/** jsonKeyword says what the top level of a JSON file says about `$schema`; null for a file that is no object. */
function jsonKeyword(
  top: Map<string, Uint8Array> | null | undefined,
): Keyword | null {
  if (top === undefined) {
    return null;
  }
  const raw = top?.get("$schema");
  if (raw === undefined) {
    return { kind: "absent" };
  }
  try {
    return {
      kind: "string",
      uri: unmarshalJSON(raw, { kind: "string" }) as string,
    };
  } catch {
    return { kind: "other" };
  }
}

/** jsonSchema says whether a JSON object names a known draft in its `$schema`. */
function jsonSchema(
  top: Map<string, Uint8Array> | null,
  data: Uint8Array,
  tooDeep: boolean,
): RawSchema | null {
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

function analyseYAML(
  rel: string,
  size: number,
  text: StructuredText,
): RawFacts {
  const data = text.body;
  const { docs, error } = text.yaml ?? { docs: [], error: null };
  const tooDeep = nodesTooDeep(docs);
  const latin = latin1(data);
  const openAPI = yamlDescribesAPI(docs, error !== null, latin)
    ? {
        remoteRef: remoteRefPattern.test(latin),
        fragment: tooDeep || error !== null ? null : fragmentCopy(data, docs),
      }
    : null;
  const manifest = hasKubernetesDocument(docs);
  return {
    size,
    text: text.kind,
    parseError: error,
    tooDeep,
    openAPI,
    schema: size > maxSchemaBytes ? null : yamlSchema(docs),
    unexamined: notExamined(rel, size, yamlKeyword(docs, error !== null)),
    manifestDocs: manifest ? docs : null,
  };
}

/**
 * yamlKeyword says what the top level of the first document of a YAML file
 * says about `$schema`, read from the nodes so that a large file is not
 * decoded; null for a document that is no mapping. A file that stopped at a
 * syntax error says nothing about a `$schema` it did not reach.
 */
function yamlKeyword(
  docs: readonly yaml.Node[],
  broken: boolean,
): Keyword | null {
  const doc = docs[0];
  let top: yaml.Node | null | undefined =
    doc?.kind === yaml.DocumentNode ? doc.content[0] : doc;
  if (top?.kind === yaml.AliasNode) {
    top = top.alias;
  }
  if (top?.kind !== yaml.MappingNode) {
    return null;
  }
  let found: yaml.Node | undefined;
  for (let i = 0; i + 1 < top.content.length; i += 2) {
    const k = top.content[i];
    if (
      k?.kind === yaml.ScalarNode &&
      k.value === "$schema" &&
      yaml.shortTagOf(k) === strTag
    ) {
      found = top.content[i + 1];
    }
  }
  if (found === undefined) {
    return broken ? null : { kind: "absent" };
  }
  if (found.kind === yaml.AliasNode && found.alias !== null) {
    found = found.alias;
  }
  return found.kind === yaml.ScalarNode && yaml.shortTagOf(found) === strTag
    ? { kind: "string", uri: found.value }
    : { kind: "other" };
}

/**
 * yamlSchema says whether the first document of a YAML file is a mapping
 * whose `$schema` names a known draft, and converts it to JSON if it does.
 */
function yamlSchema(docs: readonly yaml.Node[]): RawSchema | null {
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
