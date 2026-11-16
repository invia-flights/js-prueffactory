// Where redaction replaced a value, remembered for the artifacts that are
// built from the redacted text later (spec 22, finding M6).
//
// Redaction runs before finalize, so the full-text Evidence artifacts and the
// passed-tests artifacts are made from text that holds `[REDACTED]` already.
// The placeholder alone cannot tell a replaced value from a project that
// writes that word itself, so the Redactor notes every field it changed and
// the artifact builders ask. The notes live in a WeakMap beside the objects:
// they are no part of the Report's shape and no copy of an object carries
// them.
//
// The notes live on the set's own objects, so the flag fails open: code that
// replaces a set object by a copy (spread, structuredClone, a rebuilt Evidence
// entry) between the redaction and finalize makes `redacted` read false for an
// artifact that holds a replaced value. Nothing on the Run's path copies them
// (assemble, then finishReport); artifact_redacted_assemble.test.ts walks that
// path and fails when something does.

const changed = new WeakMap<object, Set<string>>();

/** noteReplaced records that redaction replaced a value in field key of obj, or below it. */
export function noteReplaced(obj: object, key: string): void {
  let keys = changed.get(obj);
  if (keys === undefined) {
    keys = new Set<string>();
    changed.set(obj, keys);
  }
  keys.add(key);
}

/** holdsReplaced says whether redaction replaced a value in any of the named fields of obj, or below them. */
export function holdsReplaced(obj: object, keys: readonly string[]): boolean {
  const noted = changed.get(obj);
  return noted !== undefined && keys.some((k) => noted.has(k));
}
