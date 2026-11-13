// The JSON Schema drafts that schema.compile knows, by the `$schema` URI that
// names them. The target index decides once per file whether it is a schema.
import { trimSpace } from "../gocompat/strings.ts";

/** maxSchemaBytes is the size above which a file is not read as a schema. */
export const maxSchemaBytes = 4 << 20;

/**
 * schemaDrafts maps the `$schema` URIs of the drafts Ajv compiles, without
 * scheme and fragment, to the draft names the helper uses.
 */
const schemaDrafts = new Map([
  ["json-schema.org/draft-04/schema", "draft-04"],
  ["json-schema.org/draft-06/schema", "draft-06"],
  ["json-schema.org/draft-07/schema", "draft-07"],
  ["json-schema.org/draft/2019-09/schema", "2019-09"],
  ["json-schema.org/draft/2020-12/schema", "2020-12"],
]);

/** draftOf returns the draft a `$schema` value names, or "". */
export function draftOf(uri: string): string {
  uri = trimSpace(uri);
  if (uri.endsWith("#")) {
    uri = uri.slice(0, -1);
  }
  if (uri.startsWith("http://")) {
    uri = uri.slice("http://".length);
  } else if (uri.startsWith("https://")) {
    uri = uri.slice("https://".length);
  } else {
    return "";
  }
  return schemaDrafts.get(uri) ?? "";
}

/**
 * SchemaNotExamined is why a file that looks like a JSON Schema is not
 * compiled (spec 19, ticket 19): it is named like a schema and has no
 * `$schema` (no_schema_keyword), its `$schema` names a draft of json-schema.org
 * that the helper does not compile, such as draft-03 or the alias
 * `http://json-schema.org/schema#` (draft_not_supported), or it is over
 * maxSchemaBytes (too_large). A target that follows more `$ref` files than the
 * cap has the fourth cause (too_many_references), and a file it reached that
 * is over maxSchemaBytes has too_large.
 */
export type SchemaNotExamined =
  | "no_schema_keyword"
  | "draft_not_supported"
  | "too_large"
  | "too_many_references";

/** schemaFileName says whether a path is named like a schema: `*.schema.json`, `*.schema.yaml` or `*.schema.yml`. */
export function schemaFileName(rel: string): boolean {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  return (
    name.endsWith(".schema.json") ||
    name.endsWith(".schema.yaml") ||
    name.endsWith(".schema.yml")
  );
}

/**
 * namesJSONSchemaDraft says whether a `$schema` value is a URI of
 * json-schema.org, the home of the drafts. A `$schema` of another host (a
 * schemastore URL in a tsconfig, say) names the schema of a document, not a
 * draft.
 */
export function namesJSONSchemaDraft(uri: string): boolean {
  const u = trimSpace(uri);
  return (
    u.startsWith("http://json-schema.org/") ||
    u.startsWith("https://json-schema.org/")
  );
}

/** Keyword is what the top level of a file says about `$schema`. */
export type Keyword =
  /** absent: the top level is a mapping (or null) without the key. */
  | { kind: "absent" }
  | { kind: "string"; uri: string }
  /** other: the key holds something that is no string. */
  | { kind: "other" };

/**
 * notExamined says why a file is no target although it looks like a schema:
 * keyword is what its top level says (null for a file that is no mapping or
 * does not parse) and size the length of the file. It says null for a file
 * that is a target.
 */
export function notExamined(
  rel: string,
  size: number,
  keyword: Keyword | null,
): SchemaNotExamined | null {
  if (keyword === null) {
    return null;
  }
  if (keyword.kind === "string") {
    if (draftOf(keyword.uri) !== "") {
      return size > maxSchemaBytes ? "too_large" : null;
    }
    return namesJSONSchemaDraft(keyword.uri) ? "draft_not_supported" : null;
  }
  return keyword.kind === "absent" && schemaFileName(rel)
    ? "no_schema_keyword"
    : null;
}
