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
