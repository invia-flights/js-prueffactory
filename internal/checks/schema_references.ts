// The files a JSON Schema reaches through `$ref` (spec 19, ticket 19, P8).
// schema.compile gives the helper only the schemas that name a draft in their
// `$schema`; a schema that points at a sibling file without `$schema` got an
// `unresolved-ref` error for a file that exists. This module follows the
// references of every target on the host, through the guarded reader, and
// hands the helper the files it found as schemas of the referring file's
// draft. The helper never opens a project path.
//
// A reference is followed when it is relative, stays inside the Snapshot and
// names a regular file of the project (a link, a missing file, a folder and a
// path that leaves the Snapshot stay `unresolved-ref` in the helper). A file
// of 4 MiB or more is not loaded: the reference is answered with the empty
// schema and the file is named in the Limitation with the cause `too_large`.
// At most maxReferencedFiles files are followed per target, and the files of
// all targets together are held up to maxReferencedTotalBytes; a target that
// has more references is named with `too_many_references`.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { posix } from "node:path";

import type { Project } from "../discovery/discovery.ts";
import { unmarshalNode } from "../yamlv3/yaml.ts";
import { jsonTooDeep, nodesTooDeep } from "./document_depth.ts";
import { jsonValue, marshalValue } from "./document_json.ts";
import { maxSchemaBytes } from "./schema_drafts.ts";
import type { SchemaTarget } from "./schema_compile.ts";
import { readStructuredBytes, structuredText } from "./structured_file.ts";
import { Turns } from "./turns.ts";

/** maxReferencedFiles is how many files one target follows through `$ref`. */
export const maxReferencedFiles = 200;

/**
 * maxReferencedTotalBytes is how many bytes of referenced files one Run
 * holds for the helper, over all targets.
 */
export const maxReferencedTotalBytes = 32 << 20;

/**
 * maxUnloadedNamed is how many files a target names to the helper as not
 * loaded. A target with more is capped (TargetReferences.capped), which the
 * Limitation names with the cause too_many_references.
 */
export const maxUnloadedNamed = 1000;

/** TargetReferences is what one target reaches. */
export interface TargetReferences {
  /** loaded are the files the helper gets, in the order they were reached. */
  loaded: string[];
  /** tooLarge are the files that were reached and are not loaded for their size. */
  tooLarge: string[];
  /**
   * unloaded are the files that exist and are not loaded, for their size or
   * because of the cap; the helper answers a reference to them with the
   * empty schema.
   */
  unloaded: string[];
  /** capped says that the cap of files or bytes stopped the target's references. */
  capped: boolean;
}

/** ReferenceSet is what schemaReferences found for all targets. */
export interface ReferenceSet {
  /** files holds the JSON of every loaded file that is no target itself. */
  files: Map<string, Uint8Array>;
  /** targets holds the references of each target, by path. */
  targets: Map<string, TargetReferences>;
}

/**
 * ReferenceCaps are the caps; a test passes smaller ones. unloaded is how many
 * files a target names to the helper as not loaded; a target with more is
 * capped, so that the Limitation says that it reaches more than the helper
 * is told of.
 */
export interface ReferenceCaps {
  files: number;
  bytes: number;
  unloaded?: number;
}

/** Doc is a file that was read for its references. */
type Doc =
  | { kind: "doc"; json: Uint8Array; refs: string[] }
  | { kind: "too_large" }
  | { kind: "absent" }
  | { kind: "budget" };

const skippedKeys = new Set(["enum", "const", "default", "examples"]);

/**
 * refStrings returns the string values of the `$ref` keywords of a parsed
 * schema, in no particular order. A `$ref` below enum, const, default or
 * examples is data. The walk has a stack of its own.
 */
function refStrings(root: unknown): string[] {
  const out: string[] = [];
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      // Children go on the stack in reverse, so that they come off in the
      // order of the document.
      for (let i = (node as unknown[]).length - 1; i >= 0; i--) {
        stack.push((node as unknown[])[i]);
      }
    } else if (node !== null && typeof node === "object") {
      const entries = Object.entries(node as Record<string, unknown>);
      for (const [k, v] of entries) {
        if (k === "$ref" && typeof v === "string") {
          out.push(v);
        }
      }
      for (const [k, v] of entries.reverse()) {
        if (!(k === "$ref" && typeof v === "string") && !skippedKeys.has(k)) {
          stack.push(v);
        }
      }
    }
  }
  return out;
}

/**
 * resolveRef returns the project path a reference of the file `from` names,
 * or null for a reference that names no project file: the same document, an
 * absolute URL or path, and a path that leaves the Snapshot.
 */
export function resolveRef(from: string, ref: string): string | null {
  const hash = ref.indexOf("#");
  let path = hash < 0 ? ref : ref.slice(0, hash);
  const query = path.indexOf("?");
  if (query >= 0) {
    path = path.slice(0, query);
  }
  if (
    path === "" ||
    path.startsWith("/") ||
    /^[a-z][a-z0-9+.-]*:/i.test(path)
  ) {
    return null;
  }
  try {
    path = decodeURI(path);
  } catch {
    // Keep the text as written.
  }
  const joined = posix.join(posix.dirname(from), path);
  if (joined === ".." || joined.startsWith("../") || joined === ".") {
    return null;
  }
  return joined;
}

/** jsonOf returns the JSON of a file as a compact value, or undefined. */
function jsonOf(path: string, data: Uint8Array): Uint8Array | undefined {
  const text = structuredText(path, data);
  if (text.kind === "json") {
    if (jsonTooDeep(text.body)) {
      return undefined;
    }
    return text.body;
  }
  if (text.kind === "yaml" && text.yaml !== null) {
    if (nodesTooDeep(text.yaml.docs)) {
      return undefined;
    }
    let v: unknown;
    try {
      v = unmarshalNode(text.yaml.docs[0] ?? null, { kind: "any" });
    } catch {
      return undefined;
    }
    if (!(v instanceof Map)) {
      return undefined;
    }
    const top = jsonValue(v);
    const json = top === undefined ? undefined : marshalValue(top);
    return json === undefined ? undefined : Buffer.from(json, "utf8");
  }
  return undefined;
}

/**
 * schemaReferences follows the `$ref` keywords of the targets through the
 * files of the project, up to the caps above. It gives the event loop a turn
 * at least every 50 ms and rejects when the signal has ended.
 */
export async function schemaReferences(
  p: Project,
  targets: readonly SchemaTarget[],
  signal: AbortSignal,
  caps: ReferenceCaps = {
    files: maxReferencedFiles,
    bytes: maxReferencedTotalBytes,
  },
): Promise<ReferenceSet> {
  const turns = new Turns(signal);
  const known = new Set<string>();
  for (const f of p.files) {
    known.add(f.path);
  }
  const byPath = new Map<string, SchemaTarget>();
  for (const t of targets) {
    byPath.set(t.path, t);
  }
  const docs = new Map<string, Doc>();
  let held = 0;
  const files = new Map<string, Uint8Array>();
  const result: ReferenceSet = { files, targets: new Map() };

  // regularSize says how big a regular file of the project is: not a link,
  // not a folder, not a file the walk did not list.
  const regularSize = (path: string): number | undefined => {
    if (!known.has(path)) {
      return undefined;
    }
    try {
      const st = lstatSync(join(p.root, path));
      return st.isFile() ? st.size : undefined;
    } catch {
      return undefined;
    }
  };

  const load = (path: string): Doc => {
    const cached = docs.get(path);
    if (cached !== undefined) {
      return cached;
    }
    let doc: Doc;
    const target = byPath.get(path);
    if (target !== undefined) {
      doc = {
        kind: "doc",
        json: target.schema,
        refs: refStrings(
          JSON.parse(Buffer.from(target.schema).toString("utf8")),
        ),
      };
    } else {
      doc = loadFile(path);
    }
    docs.set(path, doc);
    return doc;
  };

  const loadFile = (path: string): Doc => {
    const data = readStructuredBytes(p.root, path, maxSchemaBytes);
    if (!(data instanceof Uint8Array)) {
      return { kind: data.kind === "too_large" ? "too_large" : "absent" };
    }
    const json = jsonOf(path, data);
    if (json === undefined) {
      return { kind: "absent" };
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(json).toString("utf8"));
    } catch {
      return { kind: "absent" };
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { kind: "absent" };
    }
    if (held + json.length > caps.bytes) {
      return { kind: "budget" };
    }
    held += json.length;
    files.set(path, json);
    return { kind: "doc", json, refs: refStrings(value) };
  };

  for (const target of targets) {
    await turns.next();
    const mine: TargetReferences = {
      loaded: [],
      tooLarge: [],
      unloaded: [],
      capped: false,
    };
    const seen = new Set<string>([target.path]);
    const queue: string[] = [target.path];
    for (const from of queue) {
      const doc = load(from);
      if (doc.kind !== "doc") {
        continue;
      }
      for (const ref of doc.refs) {
        await turns.next();
        const path = resolveRef(from, ref);
        if (path === null || seen.has(path)) {
          continue;
        }
        seen.add(path);
        const size = regularSize(path);
        if (size === undefined) {
          continue;
        }
        const leave = (): void => {
          if (mine.unloaded.length < (caps.unloaded ?? maxUnloadedNamed)) {
            mine.unloaded.push(path);
          } else {
            mine.capped = true;
          }
        };
        if (size > maxSchemaBytes) {
          mine.tooLarge.push(path);
          leave();
          continue;
        }
        if (mine.loaded.length >= caps.files) {
          mine.capped = true;
          leave();
          continue;
        }
        const next = load(path);
        if (next.kind === "too_large") {
          mine.tooLarge.push(path);
          leave();
        } else if (next.kind === "budget") {
          mine.capped = true;
          leave();
        } else if (next.kind === "doc") {
          mine.loaded.push(path);
          queue.push(path);
        }
      }
    }
    result.targets.set(target.path, mine);
  }
  return result;
}
