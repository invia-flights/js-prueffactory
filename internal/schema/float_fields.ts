// The number fields of the Report that hold fractions: the fields whose schema
// says "number" and not "integer". The schema is the one list; a field that
// changes its type there is read as the new type from then on.

import {
  type JSONObject,
  own,
  readSchema,
  schemaPaths,
} from "./schema_paths.ts";

let cached: ReadonlySet<string> | undefined;

/** allowsFractions reports whether the node's type is a number that may have a fraction. */
function allowsFractions(n: JSONObject): boolean {
  const type = own(n, "type");
  return type === "number" || (Array.isArray(type) && type.includes("number"));
}

/**
 * floatPaths returns the number fields of the Report that may have a
 * fraction, as dotted JSON paths: "benchmark.areas.parts.score". Arrays add
 * no segment, so "benchmark.areas.score" is the score of every area. Without
 * an argument it reads report.schema.json beside this file; the result is
 * then shared and callers must not change it. A test hands the schema
 * document it wants to read, and gets a new set.
 */
export function floatPaths(schema?: JSONObject): ReadonlySet<string> {
  if (schema !== undefined) {
    return schemaPaths(schema, allowsFractions);
  }
  cached ??= schemaPaths(readSchema(), allowsFractions);
  return cached;
}
