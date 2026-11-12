// The cuts of project and tool text that redact first and cut second (spec
// 21, ticket 07). A secret that a cut splits no longer matches the value the
// Redactor knows, so its readable half would stay in the Report. Every helper
// here takes the Run's Redactor and removes the known values from the whole
// text before it keeps a part of it. None can be called without one.
//
// The helpers of cut_text.ts cut raw text. They stay for the Checks that have
// not moved yet, and the helpers here take over from them one Check at a time.
import { fields } from "../gocompat/strings.ts";
import type { Redactor } from "../redact/redact.ts";
import { cutBytes, lastBytes, shorten, tail } from "./cut_text.ts";

/** redacted is s with every value the Redactor knows replaced. */
export function redacted(redactor: Redactor, s: string): string {
  return redactor.string(s)[0];
}

/** redactedCutBytes is cutBytes of the redacted text. */
export function redactedCutBytes(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  return cutBytes(redacted(redactor, s), n);
}

/** redactedShorten is shorten of the redacted text. */
export function redactedShorten(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  return shorten(redacted(redactor, s), n);
}

/** redactedLastBytes is lastBytes of the redacted text. */
export function redactedLastBytes(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  return lastBytes(redacted(redactor, s), n);
}

/** redactedTail is tail of the redacted text. */
export function redactedTail(redactor: Redactor, s: string, n: number): string {
  return tail(redacted(redactor, s), n);
}

/**
 * redactedOneLine is the redacted text on one line, its runs of white space
 * as one space, cut to about n bytes.
 */
export function redactedOneLine(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  return shorten(fields(redacted(redactor, s)).join(" "), n);
}
