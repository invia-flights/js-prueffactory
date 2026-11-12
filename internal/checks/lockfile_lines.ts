// The line index of a lockfile: where each entry's key stands in the text, so
// that a Finding about one of thousands of entries finds its line in one
// lookup and not in a scan of the whole text.
import { quoteJSONString } from "../gocompat/json.ts";

/**
 * lineIndexCount counts the line indexes this process has built. A test
 * reads it to show that the Checks of a Run build one per Context.
 */
export const lineIndexCount = { builds: 0 };

/**
 * LineIndex maps the key of a lockfile entry to the line and the byte
 * column (both 1-based) of its first appearance as a JSON object key. A key
 * that does not appear that way has no place.
 */
export type LineIndex = ReadonlyMap<string, readonly [number, number]>;

/** chunkBytes is how many bytes of the lockfile the scan reads between two pauses. */
const chunkBytes = 1 << 20;

/**
 * scanKeyLines finds, in one pass over the lockfile text, the first place
 * where each given entry key stands as a JSON object key: the key as Go's
 * encoder writes it (with HTML escaping, which npm never does, so a key with
 * a less-than sign, a greater-than sign or an ampersand is not found) and a
 * colon right after it. It yields after every chunkBytes bytes, so that the
 * caller can give the event loop a turn and watch its signal, and returns the
 * index. The text must be JSON.
 *
 * The place is where a search of the text for `"key":` from its start finds
 * the key, for each key, without a pass of its own.
 */
export function* scanKeyLines(
  raw: Uint8Array,
  keys: Iterable<string>,
): Generator<undefined, LineIndex> {
  lineIndexCount.builds++;
  // The JSON of each key, as the bytes of the lockfile read as Latin-1.
  const wanted = new Map<string, string[]>();
  const lengths = new Set<number>();
  for (const key of keys) {
    const bytes = Buffer.from(quoteJSONString(key, true), "utf8");
    const json = bytes.toString("latin1");
    const same = wanted.get(json);
    if (same === undefined) {
      wanted.set(json, [key]);
    } else {
      same.push(key);
    }
    lengths.add(bytes.length);
  }
  const found = new Map<string, [number, number]>();
  const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const n = raw.length;
  let line = 1;
  let lastNewline = -1;
  let pause = chunkBytes;
  let i = 0;
  while (i < n && wanted.size > 0) {
    if (i >= pause) {
      pause = i + chunkBytes;
      yield undefined;
    }
    const b = raw[i];
    i++;
    if (b === 0x0a) {
      line++;
      lastNewline = i - 1;
      continue;
    }
    if (b !== 0x22) {
      continue;
    }
    // A string starts at i - 1: find its closing quote.
    const start = i - 1;
    const startLine = line;
    const startNewline = lastNewline;
    while (i < n) {
      const c = raw[i];
      if (c === 0x5c) {
        i += 2;
        continue;
      }
      if (c === 0x22) {
        break;
      }
      if (c === 0x0a) {
        line++;
        lastNewline = i;
      }
      i++;
    }
    // i is at the closing quote. A string that a colon follows is an object key.
    if (raw[i + 1] === 0x3a && lengths.has(i + 1 - start)) {
      const json = text.toString("latin1", start, i + 1);
      for (const key of wanted.get(json) ?? []) {
        found.set(key, [startLine, start - startNewline]);
      }
      wanted.delete(json);
    }
    i++;
  }
  return found;
}
