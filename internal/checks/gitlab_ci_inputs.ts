// What repository.gitlab-ci knows about GitLab's `spec: inputs` (spec 18, P4
// and P5). The tool does not resolve inputs: a scalar that holds `$[[` is the
// place where GitLab substitutes an input, so the schema cannot judge it, and
// the header is no pipeline configuration, so the editor schema does not judge
// it either.
import { unescapePointerToken } from "../gocompat/jsonpointer.ts";
import type { Value } from "../jsonschema/jsonschema.ts";

/** reasonInputsNotResolved is the code of the Limitation of a file with inputs in its values. */
export const reasonInputsNotResolved = "gitlab_ci_inputs_not_resolved";

const inputMarker = "$[[";

/**
 * holdsInput says whether a value is a scalar that holds `$[[`, where GitLab
 * substitutes an input.
 */
export function holdsInput(v: Value | undefined): boolean {
  return typeof v === "string" && v.includes(inputMarker);
}

/**
 * valueAt returns the value at a JSON pointer of a read document, or
 * undefined when the document has none there.
 */
export function valueAt(root: Value, pointer: string): Value | undefined {
  let at: Value | undefined = root;
  if (pointer === "") return at;
  for (const raw of pointer.slice(1).split("/")) {
    const token = unescapePointerToken(raw);
    if (at instanceof Map) {
      at = at.get(token);
    } else if (Array.isArray(at) && /^(0|[1-9][0-9]*)$/.test(token)) {
      at = at[Number(token)];
    } else {
      return undefined;
    }
  }
  return at;
}

/**
 * hasInput says whether any scalar of a document holds `$[[`. It walks
 * without recursion, because a document may nest thousands of levels, and
 * visits a shared node once.
 */
export function hasInput(root: Value): boolean {
  const seen = new Set<object>();
  const todo: Value[] = [root];
  for (;;) {
    const v = todo.pop();
    if (v === undefined) return false;
    if (holdsInput(v)) return true;
    if (v instanceof Map) {
      if (seen.has(v)) continue;
      seen.add(v);
      for (const x of v.values()) todo.push(x);
    } else if (Array.isArray(v)) {
      if (seen.has(v)) continue;
      seen.add(v);
      for (const x of v) todo.push(x);
    }
  }
}

/**
 * inputsProblem is what is wrong with the `spec: inputs` of a header, or an
 * empty string. The Check verifies only that `spec.inputs`, when it is there,
 * is a mapping: GitLab's editor schema is wrong for inputs without a type, so
 * the rest of the header is not judged.
 */
export function inputsProblem(header: Value): string {
  if (!(header instanceof Map)) return "";
  const spec = header.get("spec");
  if (!(spec instanceof Map) || !spec.has("inputs")) return "";
  return spec.get("inputs") instanceof Map
    ? ""
    : "spec.inputs must be a mapping of input names to their settings.";
}
