// The credentials of .npmrc files.

import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { readPrefix } from "../checks/readcap.ts";
import { compareBytes } from "../gocompat/strings.ts";
import { trimSpaceBytes } from "../gocompat/utf8.ts";
import { appendAll } from "../gocompat/append.ts";

const base64Alphabet =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * decodeStdBase64 is Go's base64.StdEncoding.DecodeString: it returns null
 * where Go returns an error. Go skips \r and \n anywhere, wants the padding
 * and nothing after it, and does not check the unused bits of the last
 * character. Buffer.from(s, "base64") accepts far more (missing padding, the
 * URL alphabet, stray characters).
 */
export function decodeStdBase64(s: string): Buffer | null {
  const t = s.replaceAll(/[\r\n]/g, "");
  if (t.length % 4 !== 0) {
    return null;
  }
  for (let i = 0; i < t.length; i++) {
    const c = t.charAt(i);
    if (base64Alphabet.includes(c)) {
      continue;
    }
    // Padding is allowed only as "xx==" or "xxx=" at the very end.
    const fromEnd = t.length - i;
    const padded =
      c === "=" &&
      (fromEnd === 1 || (fromEnd === 2 && t.charAt(i + 1) === "="));
    if (!padded) {
      return null;
    }
    break;
  }
  return Buffer.from(t, "base64");
}

const strictUTF8 = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * NpmrcValue is a secret value of an .npmrc: its text, or, where it is not
 * UTF-8, its bytes. Go keeps such bytes in a string; a JavaScript string
 * cannot hold them, so they stay bytes and are redacted where bytes are,
 * in the artifacts (Redactor.addFrom takes both).
 */
export type NpmrcValue = string | Buffer;

/** valueOf is Go's string(b): the text of valid UTF-8, otherwise the bytes. */
function valueOf(b: Buffer): NpmrcValue {
  try {
    return strictUTF8.decode(b);
  } catch {
    return Buffer.from(b);
  }
}

/** trimBytes is Go's strings.Trim with a set of ASCII characters, on bytes. */
function trimBytes(b: Buffer, chars: string): Buffer {
  const set = Buffer.from(chars, "latin1");
  let start = 0;
  let end = b.length;
  while (start < end && set.includes(b[start] ?? -1)) {
    start++;
  }
  while (end > start && set.includes(b[end - 1] ?? -1)) {
    end--;
  }
  return b.subarray(start, end);
}

function trimSpace(b: Buffer): Buffer {
  const t = trimSpaceBytes(b);
  return Buffer.from(t.buffer, t.byteOffset, t.byteLength);
}

function hasSuffix(b: Buffer, suffix: string): boolean {
  const s = Buffer.from(suffix, "latin1");
  return b.length >= s.length && b.subarray(b.length - s.length).equals(s);
}

const newline = 0x0a;
const equals = 0x3d;
const colon = 0x3a;

/**
 * NpmrcLine is one `key=value` line of an .npmrc, as bytes (a file is not
 * always UTF-8, and Go reads it as bytes).
 */
export interface NpmrcLine {
  /** key is the text before the first "=", trimmed. */
  key: Buffer;
  /** raw is the text after the first "=", trimmed. A note after the value is still in it. */
  raw: Buffer;
  /** value is raw without the quotes around it. */
  value: Buffer;
}

/**
 * parseNpmrc is the one reader of .npmrc text in the tool: the redaction of
 * credentials and the lockfile Checks both read their lines through it. A line
 * is cut at "\n" and trimmed; an empty line, a line that starts with "#" or ";"
 * and a line without "=" are no setting. Nothing is interpolated: a value with
 * ${NAME} stays as written. The registry helper in the container cannot import
 * this function; internal/checks/npmrc_cases.testutil.ts holds the table of
 * cases that both are tested against.
 */
export function parseNpmrc(data: Uint8Array | string): NpmrcLine[] {
  const buf =
    typeof data === "string"
      ? Buffer.from(data, "utf8")
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const out: NpmrcLine[] = [];
  let from = 0;
  for (;;) {
    const nl = buf.indexOf(newline, from);
    const line = trimSpace(buf.subarray(from, nl < 0 ? buf.length : nl));
    from = nl + 1;
    const first = line[0];
    const eq = line.indexOf(equals);
    if (first !== undefined && first !== 0x23 && first !== 0x3b && eq >= 0) {
      const raw = trimSpace(line.subarray(eq + 1));
      out.push({
        key: trimSpace(line.subarray(0, eq)),
        raw,
        value: trimBytes(raw, `"'`),
      });
    }
    if (nl < 0) {
      break;
    }
  }
  return out;
}

/**
 * npmrcValues returns the secret values in the text of an .npmrc (spec 21,
 * finding S4):
 *
 * - From every value that is a URL, whatever its key (`registry`, a scoped
 *   registry, `proxy`, `https-proxy`, any other), the password, or the user
 *   when the URL has no password, as written and percent-decoded.
 * - From the values of `_authToken`, `_auth` and `_password` entries the whole
 *   value and, when it holds white space (a note after the token), also its
 *   first word of 8 bytes or more.
 * - From `_auth` and `_password` the base64-decoded text too, and for `_auth`
 *   its password half, which is what shows up if a tool prints the
 *   credentials it decoded.
 *
 * A value that is only a reference to an environment variable, such as
 * ${NPM_TOKEN}, is no secret and is left out. The file is read as bytes, as
 * Go reads it, so a value that is not UTF-8 comes back as its bytes.
 */
export function npmrcValues(data: Uint8Array | string): NpmrcValue[] {
  const out: NpmrcValue[] = [];
  const add = (v: Buffer): void => {
    if (v.length > 0) {
      out.push(valueOf(v));
    }
  };
  for (const line of parseNpmrc(data)) {
    entry(line, add);
  }
  return out;
}

// A token followed by a note is registered on its own only when its first word
// is this long, so that a short word of a sentence does not garble the Report.
const firstWordFloor = 8;

// isWhite is the white space of a value: a space, a tab and the other ASCII
// white space (a line holds no line feed).
function isWhite(c: number | undefined): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0b || c === 0x0c;
}

/** firstWord is the text of v up to its first white space, or null when v holds none. */
function firstWord(v: Buffer): Buffer | null {
  const i = v.findIndex((c) => isWhite(c));
  return i < 0 ? null : v.subarray(0, i);
}

/** isReference says that v holds a ${NAME} reference. */
function isReference(v: Buffer): boolean {
  return v.includes("${");
}

// entry adds the secret values of one line.
function entry({ key, raw, value }: NpmrcLine, add: (v: Buffer) => void): void {
  if (value.length === 0) {
    return;
  }
  urlCredentials(value, add);
  const kind = hasSuffix(key, "_authToken")
    ? "token"
    : hasSuffix(key, "_password")
      ? "password"
      : hasSuffix(key, "_auth")
        ? "auth"
        : "";
  if (kind === "") {
    return;
  }
  // The candidates: the whole value and the token that stands before a note.
  // A value that has a reference in it, such as ${NPM_TOKEN}, is no secret;
  // the check is made on each candidate, so a reference in the note does not
  // hide the token and a reference as the token does not hide a note.
  const seen: Buffer[] = [];
  const take = (c: Buffer): void => {
    if (c.length === 0 || isReference(c) || seen.some((o) => o.equals(c))) {
      return;
    }
    seen.push(c);
    credential(kind, c, add);
  };
  const token = beforeNote(raw);
  for (const c of [value, token]) {
    take(c);
    const word = firstWord(c);
    if (word !== null && word.length >= firstWordFloor) {
      take(word);
    }
  }
}

// beforeNote is the token of a value as npm's ini parser reads it: a value
// that starts with a quote ends at the matching quote, any other value ends
// at its first ; or # that has no backslash before it (with or without white
// space before it). The rest is a note. The quotes and the white space around
// the token are cut.
function beforeNote(raw: Buffer): Buffer {
  const q = raw[0];
  if (q === 0x22 || q === 0x27) {
    let end = 1;
    while (end < raw.length && raw[end] !== q) {
      end += raw[end] === 0x5c ? 2 : 1;
    }
    return trimBytes(
      trimSpace(raw.subarray(1, Math.min(end, raw.length))),
      `"'`,
    );
  }
  let end = 0;
  while (end < raw.length) {
    const c = raw[end];
    if (c === 0x5c) {
      end += 2;
      continue;
    }
    if (c === 0x3b || c === 0x23) {
      break;
    }
    end++;
  }
  return trimBytes(trimSpace(raw.subarray(0, Math.min(end, raw.length))), `"'`);
}

// credential adds a credential value and, for the base64 kinds, what it
// decodes to.
function credential(
  kind: "token" | "password" | "auth",
  v: Buffer,
  add: (v: Buffer) => void,
): void {
  add(v);
  if (kind === "token") {
    return;
  }
  const dec = decodeStdBase64(v.toString("latin1"));
  if (dec === null) {
    return;
  }
  add(dec);
  if (kind === "auth") {
    const c = dec.indexOf(colon);
    if (c >= 0) {
      add(dec.subarray(c + 1));
    }
  }
}

// urlCredentials adds the password of every URL in a value, or its user when
// there is no password. The authority is the text after "://" up to the first
// /, ?, # or white space, split at its last @, as the env rule reads it. A
// password may be written percent-encoded, so both forms are added. A
// ${NAME} reference is no credential.
function urlCredentials(value: Buffer, add: (v: Buffer) => void): void {
  const s = value.toString("latin1");
  const addPart = (part: string): void => {
    if (part === "" || part.includes("${")) {
      return;
    }
    add(Buffer.from(part, "latin1"));
    const decoded = percentDecode(part);
    if (decoded !== part) {
      add(Buffer.from(decoded, "latin1"));
    }
  };
  let pos = 0;
  for (;;) {
    const i = s.indexOf("://", pos);
    if (i < 0) {
      return;
    }
    const start = i + 3;
    pos = start;
    let end = start;
    while (end < s.length && !"/?# \t\r\v\f".includes(s.charAt(end))) {
      end++;
    }
    const authority = s.slice(start, end);
    const at = authority.lastIndexOf("@");
    if (at < 0) {
      continue;
    }
    const userinfo = authority.slice(0, at);
    const colonAt = userinfo.indexOf(":");
    const password = colonAt < 0 ? "" : userinfo.slice(colonAt + 1);
    addPart(
      password === ""
        ? userinfo.slice(0, colonAt < 0 ? undefined : colonAt)
        : password,
    );
  }
}

// percentDecode turns every %XX of a byte string (one character per byte)
// into its byte; a malformed escape stays as it is.
function percentDecode(s: string): string {
  return s.replaceAll(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

/** MaxNpmrcBytes is how much of an .npmrc file is read; the rest of a longer file is not. */
export const MaxNpmrcBytes = 16 << 20;

/** NpmrcSnapshot is what snapshotNpmrcFiles found. */
export interface NpmrcSnapshot {
  values: NpmrcValue[];
  /** cut is how many files were longer than MaxNpmrcBytes and read only up to there. */
  cut: number;
}

/**
 * snapshotNpmrcValues collects the secret values of every .npmrc file in the
 * host-side copy of the Snapshot, outside node_modules. It walks as Go's
 * filepath.WalkDir does: names in byte order, symbolic links not followed, an
 * unreadable corner skipped. It reads each file through the guarded reader.
 */
export function snapshotNpmrcValues(dir: string): NpmrcValue[] {
  return snapshotNpmrcFiles(dir).values;
}

/** snapshotNpmrcFiles is snapshotNpmrcValues that also counts the files it read only in part. */
export function snapshotNpmrcFiles(dir: string): NpmrcSnapshot {
  const out: NpmrcValue[] = [];
  let cut = 0;
  const visit = (
    p: string,
    rel: string,
    name: string,
    isDir: boolean,
    isFile: boolean,
  ): void => {
    if (isDir) {
      if (name === "node_modules") {
        return;
      }
      let entries;
      try {
        entries = readdirSync(p, { withFileTypes: true });
      } catch {
        return; // an unreadable corner must not stop the walk
      }
      entries.sort((a, b) => compareBytes(a.name, b.name));
      for (const e of entries) {
        visit(
          join(p, e.name),
          rel === "" ? e.name : `${rel}/${e.name}`,
          e.name,
          e.isDirectory(),
          e.isFile(),
        );
      }
      return;
    }
    if (name !== ".npmrc" || !isFile) {
      return;
    }
    try {
      // One byte more than the cap shows that the file goes on.
      const data = readPrefix(dir, rel, MaxNpmrcBytes + 1);
      if (data.length > MaxNpmrcBytes) {
        cut++;
      }
      appendAll(out, npmrcValues(data.subarray(0, MaxNpmrcBytes)));
    } catch {
      // unreadable: nothing to collect
    }
  };
  try {
    const st = lstatSync(dir);
    visit(dir, "", basename(dir), st.isDirectory(), st.isFile());
  } catch {
    // a missing Snapshot holds no credentials
  }
  return { values: out, cut };
}
