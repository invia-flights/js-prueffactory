// The cuts of project and tool text that redact first and cut second (spec
// 21, ticket 07). A secret that a cut splits no longer matches the value the
// Redactor knows, so its readable half would stay in the Report. Every helper
// here takes the Run's Redactor and removes the known values from the whole
// text before it keeps a part of it. None can be called without one.
//
// The helpers of cut_text.ts cut raw text. They stay for the Checks that have
// not moved yet, and the helpers here take over from them one Check at a time.
import { cutUTF8, fields, utf8Length } from "../gocompat/strings.ts";
import type { Redactor } from "../redact/redact.ts";
import { quote, withoutControls } from "../resultset/quote.ts";
import { cutBytes, lastBytes, shorten, tail } from "./cut_text.ts";

// Format characters (Cf): the bidi controls and the zero-width characters.
// A title in a code span that held one would read differently from its bytes.
const formatCharacters = /\p{Cf}/gu;

// hasHiddenCharacters is true for a text with a control character that is no
// white space (a tab and the line breaks are common) or a format character.
const hasHiddenCharacters = /[^\P{Cc}\t-\r]|\p{Cf}/u;

/** withoutHiddenCharacters drops the control and format characters of a text. */
function withoutHiddenCharacters(s: string): string {
  return withoutControls(s).replace(formatCharacters, "");
}

/**
 * redacted is s with every value the Redactor knows replaced. A value with a
 * control or format character inside it (a zero-width space is enough) is no
 * match for the Redactor, but a later cleaning of the text would join it
 * again into the readable value. So a text with such characters is also
 * matched without them, and when that finds a value the text is returned
 * without them, redacted.
 */
export function redacted(redactor: Redactor, s: string): string {
  const [out] = redactor.string(s);
  if (!hasHiddenCharacters.test(out)) {
    return out;
  }
  const [flat, n] = redactor.string(withoutHiddenCharacters(out));
  return n > 0 ? flat : out;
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

/**
 * oneLineOfProjectText is project text made safe to show in a trusted field,
 * before any cut: the known secrets replaced, control and format characters
 * dropped, and every run of white space (line breaks of every kind included)
 * one space.
 */
function oneLineOfProjectText(redactor: Redactor, s: string): string {
  return fields(withoutHiddenCharacters(redacted(redactor, s))).join(" ");
}

/**
 * redactedOneLineTail is the end of a tool's text for a reason: the redacted
 * text on one line, without control and format characters, at most n bytes of
 * its end with "..." where the start was cut. A tool's stderr echoes the
 * project's words and has line breaks, so a reason that quotes it holds this
 * and not the raw tail (spec 21, ticket 15).
 */
export function redactedOneLineTail(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  return tail(oneLineOfProjectText(redactor, s), n);
}

/** maxQuotedTitleBytes is the most a quoted title takes, its delimiters included. */
export const maxQuotedTitleBytes = 200;

/**
 * redactedQuotedTitle is the free text of a test (a title, a scope) for a
 * trusted field (title, message, reason): the redacted text on one line as a
 * Markdown code span of at most max bytes (200 unless the title of the
 * Finding has less room), the delimiters included, with "..." where the text was cut. A long run of backticks in the
 * text makes a long delimiter, so the text is cut shorter until the span fits.
 * The full text belongs in the test case and in Evidence.
 */
export function redactedQuotedTitle(
  redactor: Redactor,
  title: string,
  max = maxQuotedTitleBytes,
): string {
  const line = oneLineOfProjectText(redactor, title);
  const floor = 8;
  let room = max;
  for (;;) {
    const kept =
      utf8Length(line) > room ? cutUTF8(line, room - 3) + "..." : line;
    const span = quote(kept);
    const excess = utf8Length(span) - max;
    if (excess <= 0 || room <= floor) {
      return span;
    }
    room = Math.max(floor, room - excess);
  }
}

/**
 * redactedErrorText is the text of an error, a warning or a tool for the
 * message of a Finding: the redacted text on one line, without control and
 * format characters, cut to about n bytes with "..." where it was cut. The
 * full text belongs in Evidence. n is at most 497, so that the text stays
 * within 500 bytes.
 */
export function redactedErrorText(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  return shorten(oneLineOfProjectText(redactor, s), Math.min(n, 497));
}
