// A walk over the report schema that lists the fields whose schema node meets
// a condition, as dotted JSON paths: "findings.locations.path_base". Arrays add
// no segment, so that path names the field of every location of every Finding.

import { readFileSync } from "node:fs";

/** maxSchemaDepth stops a schema that refers to itself. */
const maxSchemaDepth = 64;

export type JSONObject = Record<string, unknown>;

export function isObject(v: unknown): v is JSONObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function own(n: JSONObject, key: string): unknown {
  return Object.hasOwn(n, key) ? n[key] : undefined;
}

/** readSchema reads report.schema.json beside this file. */
export function readSchema(): JSONObject {
  const doc = JSON.parse(
    readFileSync(new URL("report.schema.json", import.meta.url), "utf8"),
  ) as unknown;
  if (!isObject(doc)) {
    throw new Error("schema: report.schema.json is not a JSON object");
  }
  return doc;
}

/**
 * schemaPaths returns the paths of the fields whose schema node satisfies
 * matches. Every keyword that applies to the same value (allOf, oneOf, if,
 * then, a $ref and so on) is followed with the same path; properties add a
 * segment and items add none.
 */
export function schemaPaths(
  root: JSONObject,
  matches: (node: JSONObject) => boolean,
): Set<string> {
  const out = new Set<string>();
  walk(root, root, "", out, matches, 0);
  return out;
}

function walk(
  root: JSONObject,
  node: unknown,
  path: string,
  out: Set<string>,
  matches: (node: JSONObject) => boolean,
  depth: number,
): void {
  if (!isObject(node) || depth > maxSchemaDepth) {
    return;
  }
  if (path !== "" && matches(node)) {
    out.add(path);
  }
  const ref = own(node, "$ref");
  if (typeof ref === "string") {
    const target = resolveRef(root, ref);
    if (target !== undefined) {
      walk(root, target, path, out, matches, depth + 1);
    }
  }
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    const list = own(node, key);
    if (Array.isArray(list)) {
      for (const sub of list) {
        walk(root, sub, path, out, matches, depth + 1);
      }
    }
  }
  for (const key of ["if", "then", "else", "items", "contains", "not"]) {
    if (Object.hasOwn(node, key)) {
      walk(root, node[key], path, out, matches, depth + 1);
    }
  }
  const prefixItems = own(node, "prefixItems");
  if (Array.isArray(prefixItems)) {
    for (const sub of prefixItems) {
      walk(root, sub, path, out, matches, depth + 1);
    }
  }
  const props = own(node, "properties");
  if (isObject(props)) {
    for (const [name, sub] of Object.entries(props)) {
      const child = path === "" ? name : `${path}.${name}`;
      walk(root, sub, child, out, matches, depth + 1);
    }
  }
}

/** resolveRef follows a local reference such as "#/$defs/sha256". */
function resolveRef(root: JSONObject, ref: string): unknown {
  if (!ref.startsWith("#/")) {
    return undefined;
  }
  let cur: unknown = root;
  for (let part of ref.slice(2).split("/")) {
    if (!isObject(cur)) {
      return undefined;
    }
    part = part.replaceAll("~1", "/").replaceAll("~0", "~");
    cur = own(cur, part);
  }
  return cur;
}
