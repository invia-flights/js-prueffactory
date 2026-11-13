// Where a dependency stands in a package.json: the line and the byte column
// of its name in the `dependencies`, `devDependencies` or
// `optionalDependencies` object, for a Finding that is about the dependency
// the project declares and not about a lockfile entry.

/** dependencySections are the objects of a package.json that list dependencies. */
export const dependencySections = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;

/**
 * ManifestLines maps `section` and the dependency name, joined by a line
 * break (see manifestLineKey), to the 1-based line and byte column of the
 * name's first appearance in that section.
 */
export type ManifestLines = ReadonlyMap<string, readonly [number, number]>;

/** manifestLineKey is the key of ManifestLines for a section and a dependency name. */
export function manifestLineKey(section: string, name: string): string {
  return section + "\n" + name;
}

/** chunkBytes is how many bytes the scan reads between two pauses. */
const chunkBytes = 1 << 20;

const quote = 0x22;
const backslash = 0x5c;
const newline = 0x0a;
const colon = 0x3a;

/** isSpace says whether a byte is JSON whitespace. */
function isSpace(b: number | undefined): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/** decodeKey is the text of the JSON string raw[start..end], quotes included, or null when it is no valid string. */
function decodeKey(raw: Uint8Array, start: number, end: number): string | null {
  const bytes = Buffer.from(raw.buffer, raw.byteOffset + start, end - start);
  try {
    const v: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/**
 * scanManifestLines finds, in one pass over the text of a package.json, the
 * place of each wanted dependency name in the dependency sections. It keeps
 * no stack: a key at depth 1 names the section, and a key at depth 2 below a
 * section is a dependency. It yields after every chunkBytes bytes, so that
 * the caller can give the event loop a turn and watch its signal, and
 * returns the places it found. A text that is not JSON gives what stands
 * before its first error in the scan's own reading; callers use the places
 * for a location only and fall back to the file.
 */
export function* scanManifestLines(
  raw: Uint8Array,
  wanted: ReadonlySet<string>,
): Generator<undefined, ManifestLines> {
  const found = new Map<string, [number, number]>();
  const n = raw.length;
  let depth = 0;
  let section = "";
  let line = 1;
  let lastNewline = -1;
  let pause = chunkBytes;
  let i = 0;
  while (i < n) {
    if (i >= pause) {
      pause = i + chunkBytes;
      yield undefined;
    }
    const b = raw[i];
    i++;
    if (b === newline) {
      line++;
      lastNewline = i - 1;
    } else if (b === 0x7b || b === 0x5b) {
      depth++;
    } else if (b === 0x7d || b === 0x5d) {
      depth--;
    } else if (b === quote) {
      const start = i - 1;
      const startLine = line;
      const startColumn = start - lastNewline;
      while (i < n && raw[i] !== quote) {
        if (raw[i] === backslash) {
          i++;
        }
        if (raw[i] === newline) {
          line++;
          lastNewline = i;
        }
        i++;
      }
      i++; // the closing quote
      let j = i;
      while (j < n && isSpace(raw[j])) {
        j++;
      }
      if (raw[j] !== colon || (depth !== 1 && depth !== 2)) {
        continue;
      }
      if (depth === 1) {
        const name = decodeKey(raw, start, Math.min(i, n));
        section = name !== null && isSection(name) ? name : "";
      } else if (section !== "") {
        const name = decodeKey(raw, start, Math.min(i, n));
        if (name !== null && wanted.has(name)) {
          const key = manifestLineKey(section, name);
          if (!found.has(key)) {
            found.set(key, [startLine, startColumn]);
          }
        }
      }
    }
  }
  return found;
}

function isSection(name: string): boolean {
  return (dependencySections as readonly string[]).includes(name);
}
