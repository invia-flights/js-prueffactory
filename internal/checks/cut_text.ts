// The cuts of project and tool text. Every one cuts between characters, so
// the result is valid UTF-8 whenever the text was. Lengths are UTF-8 bytes, as
// in Go.
import { cutUTF8, trimSpace, utf8Length } from "../gocompat/strings.ts";

/** cutBytes is the first n bytes of s, ending at a character. */
export function cutBytes(s: string, n: number): string {
  return cutUTF8(s, n);
}

/** shorten is s cut to about n bytes, with "..." where it was cut. */
export function shorten(s: string, n: number): string {
  if (utf8Length(s) <= n) {
    return s;
  }
  return cutBytes(s, n) + "...";
}

/** lastBytes returns the last n bytes of s, starting at a character. */
export function lastBytes(s: string, n: number): string {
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
export function tail(s: string, n: number): string {
  s = trimSpace(s);
  if (utf8Length(s) <= n) {
    return s;
  }
  return "..." + lastBytes(s, n);
}

/** cutList shortens a list to n entries and says how many were left out. */
export function cutList(list: readonly string[], n: number): string[] {
  if (list.length <= n) {
    return [...list];
  }
  return [...list.slice(0, n), `and ${String(list.length - n)} more`];
}

/**
 * aroundColumn cuts the long lines of a compiler message. The message has the
 * place of the error in its first line, the source line below it and a caret
 * line below that. A source line over twice reach characters keeps reach
 * characters on each side of the column, and the caret line is moved with it;
 * "..." marks each cut. Any other line over that length keeps its start. A
 * column of 0 means that it is not known.
 */
export function aroundColumn(
  text: string,
  column: number,
  reach: number,
): string {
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
