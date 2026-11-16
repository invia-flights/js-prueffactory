// What makes a JSON or YAML file a description of an API for api.lint (spec 19,
// ticket 17, finding P9): its root is a map, and the key `openapi` or
// `swagger` holds a string or a number that reads as a version. `2.0` is the
// version of `swagger`; `openapi` takes `3.` and a minor version. A config
// file with `swagger: {enabled: true}` is no description, and Redocly never
// sees it.
import { unmarshal, type Schema } from "../gocompat/unmarshal.ts";
import * as yaml from "../yamlv3/yaml.ts";

// A version of OpenAPI 3: 3.0, 3.0.3, 3.1.0, 3.1.0-rc1.
const openAPIVersion = /^3\.[0-9]+(?:\.[0-9]+)?(?:[-+][0-9A-Za-z.+-]*)?$/;
const swaggerVersion = /^2\.0$/;

/** isVersionOf says whether the text of a value reads as a version of the key. */
export function isVersionOf(key: string, text: string): boolean {
  return (key === "swagger" ? swaggerVersion : openAPIVersion).test(text);
}

const versionKeys = ["openapi", "swagger"] as const;

const str: Schema = { kind: "string" };

/**
 * jsonDescribesAPI says whether the top-level values of a JSON object (as raw
 * texts, by key) hold a version at `openapi` or at `swagger`.
 */
export function jsonDescribesAPI(
  top: ReadonlyMap<string, Uint8Array>,
): boolean {
  for (const key of versionKeys) {
    const raw = top.get(key);
    if (raw === undefined) {
      continue;
    }
    const text = Buffer.from(raw).toString("latin1").trim();
    let version: string;
    if (text.startsWith('"')) {
      try {
        version = unmarshal(raw, str) as string;
      } catch {
        continue;
      }
    } else if (/^-?[0-9]/.test(text)) {
      version = text;
    } else {
      continue;
    }
    if (isVersionOf(key, version)) {
      return true;
    }
  }
  return false;
}

// The key line of a file whose first document does not parse: the root cannot
// be read as a map, so the line with the key and a version value decides. The
// patterns run on the bytes as Latin-1 text, so that every byte is one
// character.
const keyLine =
  /(?:^|(?<=\n))["']?(openapi|swagger)["']?[ \t]*:[ \t]*["']?([0-9][0-9A-Za-z.+-]*)/;

/**
 * yamlDescribesAPI says whether the first document of a YAML file is a map
 * with a version at `openapi` or `swagger`. When the file does not parse in
 * its first document, the first line that holds the key and a version decides.
 */
export function yamlDescribesAPI(
  docs: readonly yaml.Node[],
  parseFailed: boolean,
  latin1Text: string,
): boolean {
  const first = docs[0];
  if (first === undefined) {
    if (!parseFailed) {
      return false;
    }
    const m = keyLine.exec(latin1Text);
    return m !== null && isVersionOf(m[1] ?? "", m[2] ?? "");
  }
  const root = first.content[0];
  if (root?.kind !== yaml.MappingNode) {
    return false;
  }
  for (let i = 0; i + 1 < root.content.length; i += 2) {
    const key = root.content[i];
    const value = root.content[i + 1];
    if (
      key?.kind !== yaml.ScalarNode ||
      value?.kind !== yaml.ScalarNode ||
      !(versionKeys as readonly string[]).includes(key.value)
    ) {
      continue;
    }
    const tag = yaml.shortTagOf(value);
    if (
      (tag === "!!str" || tag === "!!int" || tag === "!!float") &&
      isVersionOf(key.value, value.value)
    ) {
      return true;
    }
  }
  return false;
}
