// The string fields of the Report whose value the JSON Schema fixes. Redaction
// never rewrites them.

import {
  type JSONObject,
  own,
  readSchema,
  schemaPaths,
} from "./schema_paths.ts";

let cached: ReadonlySet<string> | undefined;

/**
 * closedPaths returns the string fields whose value the schema fixes, as
 * dotted JSON paths: "findings.locations.path_base". A field is closed when
 * its schema has an enum or const with a string in it, a pattern or a format,
 * and is not marked x-untrusted (see closesString). Its value then comes from a set or a shape the schema owns and not from the
 * project, so nothing may rewrite it, whatever the text it holds looks like.
 * Arrays add no segment, so "findings.locations.path_base" is the path_base of
 * every location of every Finding.
 *
 * It reads report.schema.json beside this file, so a field added to the schema
 * later is closed from then on without a change elsewhere. The result is
 * shared; callers must not change it.
 */
export function closedPaths(): ReadonlySet<string> {
  cached ??= schemaPaths(readSchema(), closesString);
  return cached;
}

/** closesString reports whether the node fixes the value of a string. */
function closesString(n: JSONObject): boolean {
  // A field marked as project text (x-untrusted) is not closed by a pattern: a
  // pattern there states a rule that the text must follow (a location path is
  // relative), and redaction rewrites the text within that rule.
  if (own(n, "x-untrusted") === true) {
    return false;
  }
  if (Object.hasOwn(n, "pattern") || Object.hasOwn(n, "format")) {
    return true;
  }
  if (typeof own(n, "const") === "string") {
    return true;
  }
  const list = own(n, "enum");
  return Array.isArray(list) && list.some((v) => typeof v === "string");
}
