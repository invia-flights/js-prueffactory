// The cuts of project and tool text that redact first and cut second (spec
// 21, ticket 07). A secret that a cut splits no longer matches the value the
// Redactor knows, so its readable half would stay in the Report. Every helper
// here takes the Run's Redactor and removes the known values from the whole
// text before it keeps a part of it. None can be called without one.
//
// The cuts of raw text (the first n bytes, the last n bytes, "..." where a
// text was cut) are private to this module: no Check and no part of the engine
// can cut text of a tool or of the project without the Run's Redactor (spec
// 21, ticket 08). cut_text.ts holds only the cut of a list of names.
import { cutUTF8, fields, trimSpace, utf8Length } from "../gocompat/strings.ts";
import { goString, trimSpaceBytes } from "../gocompat/utf8.ts";
import type { Redactor } from "../redact/redact.ts";
import { withoutHiddenCharacters } from "../resultset/hidden_characters.ts";
import { quote } from "../resultset/quote.ts";

/** cutBytes is the first n bytes of s, ending at a character. */
function cutBytes(s: string, n: number): string {
  return cutUTF8(s, n);
}

/** shorten is s cut to about n bytes, with "..." where it was cut. */
function shorten(s: string, n: number): string {
  if (utf8Length(s) <= n) {
    return s;
  }
  return cutBytes(s, n) + "...";
}

/** lastBytes returns the last n bytes of s, starting at a character. */
function lastBytes(s: string, n: number): string {
  const b = Buffer.from(s, "utf8");
  if (b.length <= n) {
    return s;
  }
  let start = b.length - n;
  // Skip continuation bytes (10xxxxxx), as Go skips non-rune-start bytes.
  while (start < b.length && ((b[start] ?? 0) & 0xc0) === 0x80) {
    start++;
  }
  return b.subarray(start).toString("utf8");
}

/**
 * tail is the end of s, at most n bytes of it, with "..." where the start
 * was cut.
 */
function tail(s: string, n: number): string {
  s = trimSpace(s);
  if (utf8Length(s) <= n) {
    return s;
  }
  return "..." + lastBytes(s, n);
}

/**
 * redacted is s with every value the Redactor knows replaced. A value with a
 * control or format character inside it is matched too: the Redactor itself
 * reads a text that still holds such a character a second time without them
 * (redact.ts), so that no later cleaning joins the value again.
 */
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

/**
 * redactedLastBuffer is the last n bytes of a buffer, redacted first, and
 * whether it was cut and whether a value was replaced. The bytes are matched as they are, as the content of an
 * artifact is; the cut starts at a character when the text is UTF-8.
 */
export function redactedLastBuffer(
  redactor: Redactor,
  b: Buffer,
  n: number,
): { content: Buffer; cut: boolean; redacted: boolean } {
  const [hidden, count] = redactor.bytes(b);
  const whole = Buffer.from(
    hidden.buffer,
    hidden.byteOffset,
    hidden.byteLength,
  );
  if (whole.length <= n) {
    return { content: whole, cut: false, redacted: count > 0 };
  }
  let start = whole.length - n;
  for (let i = 0; i < 3 && ((whole[start] ?? 0) & 0xc0) === 0x80; i++) {
    start++;
  }
  return { content: whole.subarray(start), cut: true, redacted: count > 0 };
}

/** redactedTail is tail of the redacted text. */
export function redactedTail(redactor: Redactor, s: string, n: number): string {
  return tail(redacted(redactor, s), n);
}

/** redactedTitle is a title: the redacted text on one line, cut to about 120 bytes. */
export function redactedTitle(redactor: Redactor, s: string): string {
  return redactedOneLine(redactor, s, 120);
}

/**
 * redactedHead is the first 200 bytes of the first output that holds more
 * than white space, trimmed and cut as bytes, so that invalid UTF-8 counts one
 * byte each. An output with a known value is redacted first and then cut as
 * text; any other is cut as it is, because nothing in it can be split.
 */
export function redactedHead(
  redactor: Redactor,
  ...outputs: Uint8Array[]
): string {
  for (const o of outputs) {
    const t = trimSpaceBytes(o);
    if (t.length === 0) {
      continue;
    }
    const text = goString(t);
    const hidden = redacted(redactor, text);
    if (hidden !== text) {
      return cutBytes(trimSpace(hidden), 200);
    }
    let n = Math.min(t.length, 200);
    if (t.length > 200) {
      while (n > 0 && ((t[n] ?? 0) & 0xc0) === 0x80) {
        n--;
      }
    }
    return goString(t.subarray(0, n));
  }
  return "";
}

/**
 * redactedThen is s redacted, then changed by `normalise` (white space,
 * control characters), then redacted again. A value that only the change of
 * the text joins together, such as one with two spaces where the Redactor
 * knows one, is caught by the second pass. The cut comes after both.
 */
function redactedThen(
  redactor: Redactor,
  s: string,
  normalise: (s: string) => string,
): string {
  const once = redacted(redactor, s);
  const flat = normalise(once);
  return flat === once ? once : redacted(redactor, flat);
}

function collapseWhiteSpace(s: string): string {
  return fields(s).join(" ");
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
  return shorten(redactedThen(redactor, s, collapseWhiteSpace), n);
}

/**
 * oneLineOfProjectText is project text made safe to show in a trusted field,
 * before any cut: the known secrets replaced, control and format characters
 * dropped, and every run of white space (line breaks of every kind included)
 * one space.
 */
function oneLineOfProjectText(redactor: Redactor, s: string): string {
  return redactedThen(redactor, s, (t) =>
    collapseWhiteSpace(withoutHiddenCharacters(collapseWhiteSpace(t))),
  );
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
 * codeSpans are the Markdown code spans of a text, as CommonMark reads them: a
 * run of n backticks opens a span, the next run of exactly n backticks closes
 * it, and a run without a closing partner is plain text. Each is the index of
 * its first backtick, of the end of its closing run, and the span's content
 * with the one space of padding on each side removed. Linear in the text: no
 * run looks for its partner by scanning ahead.
 */
function codeSpans(
  text: string,
): { from: number; to: number; content: string }[] {
  const runs: { at: number; len: number }[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "`") {
      continue;
    }
    let j = i;
    while (text[j] === "`") {
      j++;
    }
    runs.push({ at: i, len: j - i });
    i = j - 1;
  }
  // partner[i] is the index of the next run of the same length after run i.
  const partner = new Array<number>(runs.length).fill(-1);
  const nextOfLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (run === undefined) {
      continue;
    }
    partner[i] = nextOfLength.get(run.len) ?? -1;
    nextOfLength.set(run.len, i);
  }
  const spans: { from: number; to: number; content: string }[] = [];
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i];
    const close = runs[partner[i] ?? -1];
    if (open === undefined || close === undefined) {
      continue;
    }
    let content = text.slice(open.at + open.len, close.at);
    if (
      content.length > 2 &&
      content.startsWith(" ") &&
      content.endsWith(" ") &&
      content.trim() !== ""
    ) {
      content = content.slice(1, -1);
    }
    spans.push({ from: open.at, to: close.at + close.len, content });
    i = partner[i] ?? i;
  }
  return spans;
}

/**
 * redactedShortQuotes is a reason that quotes text of the project in code
 * spans, with every span of more than maxQuotedTitleBytes bytes shortened as
 * redactedQuotedTitle shortens a title ("..." inside the span). The whole
 * reason is redacted first, so that a secret with a space in it is replaced
 * before any span is cut; the words around the spans are the tool's own and
 * stay as they are. Discovery keeps such a text whole (up to
 * maxQuotedSourceBytes there) because it has no Redactor yet.
 */
export function redactedShortQuotes(
  redactor: Redactor,
  reason: string,
): string {
  const text = redacted(redactor, reason);
  let out = "";
  let at = 0;
  for (const span of codeSpans(text)) {
    if (utf8Length(span.content) <= maxQuotedTitleBytes - 2) {
      continue;
    }
    out += text.slice(at, span.from);
    out += redactedQuotedTitle(redactor, span.content);
    at = span.to;
  }
  return out + text.slice(at);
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

/**
 * redactedAroundColumn is the redacted text with its long lines cut around
 * the column of an error, as for a compiler message: the first line has the
 * place of the error, the source line is below it and a caret line below
 * that. A source line over twice reach characters keeps reach characters on
 * each side of the column, and the caret line is moved with it; "..." marks
 * each cut. Any other line over that length keeps its start. A column of 0
 * means that it is not known. The values are replaced first, so the column
 * may sit a little off when one lay before it.
 */
export function redactedAroundColumn(
  redactor: Redactor,
  text: string,
  column: number,
  reach: number,
): string {
  return aroundColumn(redacted(redactor, text), column, reach);
}

function aroundColumn(text: string, column: number, reach: number): string {
  const lines = text.split("\n");
  const long = (l: string): boolean => l.length > 2 * reach + 6;
  const source = lines[1];
  if (column > 0 && source !== undefined && long(source)) {
    const chars = Array.from(source);
    const start = Math.max(0, column - 1 - reach);
    const end = Math.min(chars.length, column - 1 + reach);
    const pad = (start > 0 ? 3 : 0) + (column - 1 - start);
    lines[1] =
      (start > 0 ? "..." : "") +
      chars.slice(start, end).join("") +
      (end < chars.length ? "..." : "");
    lines[2] = " ".repeat(pad) + (lines[2] ?? "").trim().slice(0, reach);
  }
  return lines
    .map((l) => (long(l) ? l.slice(0, 2 * reach) + "..." : l))
    .join("\n");
}

/**
 * redactedByteString is a byte string (a text whose characters are the bytes
 * of a file, as the Checks hold text they never decoded) with the known
 * values replaced. The values are matched as text, so the bytes are read as
 * UTF-8 for it; a byte string without a value is returned as it is.
 */
export function redactedByteString(redactor: Redactor, s: string): string {
  const text = Buffer.from(s, "latin1").toString("utf8");
  const out = redacted(redactor, text);
  return out === text ? s : Buffer.from(out, "utf8").toString("latin1");
}

/** redactedCutByteString is cutBytes of a byte string, redacted first. */
export function redactedCutByteString(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  s = redactedByteString(redactor, s);
  if (s.length <= n) {
    return s;
  }
  // Back to the start of a UTF-8 sequence (a byte that is no 10xxxxxx).
  while (n > 0 && (s.charCodeAt(n) & 0xc0) === 0x80) {
    n--;
  }
  return s.slice(0, n);
}

/** redactedShortenByteString is shorten of a byte string, redacted first. */
export function redactedShortenByteString(
  redactor: Redactor,
  s: string,
  n: number,
): string {
  const kept = redactedCutByteString(redactor, s, n);
  return kept.length < redactedByteString(redactor, s).length
    ? kept + "..."
    : kept;
}
