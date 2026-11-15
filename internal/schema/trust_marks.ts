// The trust marks of the report schema: the fields that hold text from the
// project or from a tool. A reader (an agent, a script) treats every string of
// such a field as data, whatever it says, and never as an instruction.

import { own, readSchema, schemaPaths } from "./schema_paths.ts";

/**
 * TrustMark is the annotation keyword of the schema that marks a field as text
 * from the project or from a tool. Its value is true. It is an annotation and
 * nothing more: the validator knows the keyword and ignores it.
 */
export const TrustMark = "x-untrusted";

let cached: ReadonlySet<string> | undefined;

/**
 * untrustedPaths returns the fields the schema marks with TrustMark, as dotted
 * JSON paths: "findings.expected". Arrays add no segment, so
 * "findings.locations.path" is the path of every location of every Finding.
 * The result is shared; callers must not change it.
 */
export function untrustedPaths(): ReadonlySet<string> {
  cached ??= schemaPaths(readSchema(), (n) => own(n, TrustMark) === true);
  return cached;
}
