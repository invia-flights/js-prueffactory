// Package redact removes secret values from everything the tool writes. A
// Redactor holds the values that must never leave the process, kept in memory
// only, and replaces each of them with [REDACTED] in every string of a result
// set and in the content of every artifact.
//
// Values are compared as Go compares them: a string as its UTF-8 bytes, an
// artifact's content as bytes. Both are replaced in one pass over the bytes by
// a Matcher that holds every spelling of every value (see valueSpellings):
// matches that overlap or touch become one placeholder, and the count of
// replacements is the number of such stretches.

import type { Field, Shape } from "../gocompat/json.ts";
import { quoteJSONString } from "../gocompat/json.ts";
import { utf8Bytes, utf8Length } from "../gocompat/strings.ts";
import { decodeRune, goString, text } from "../gocompat/utf8.ts";
import {
  hiddenCharacter,
  withoutHiddenCharacters,
} from "../resultset/hidden_characters.ts";
import {
  type Artifact,
  ReportShape,
  type Set as ResultSet,
} from "../resultset/types.ts";
import { noteReplaced } from "../resultset/replaced.ts";
import { closedPaths } from "../schema/closed.ts";
import { MinLength } from "./envvalues.ts";
import { explain } from "./explain.ts";
import { Matcher, type NoteStretch } from "./matcher.ts";

export {
  EnvRule,
  type Env,
  type EnvSelection,
  looksLikeSecret,
  MinLength,
  selectEnv,
} from "./envvalues.ts";
export {
  MaxNpmrcBytes,
  type NpmrcValue,
  npmrcValues,
  snapshotNpmrcFiles,
  snapshotNpmrcValues,
} from "./npmrc.ts";

const strictUTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** utf8Text is the text of valid UTF-8 bytes, or null. */
function utf8Text(b: Uint8Array): string | null {
  try {
    return strictUTF8.decode(b);
  } catch {
    return null;
  }
}

const lenientUTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * specificEnough says whether the decoded text of a value that is not UTF-8
 * may be replaced in texts: what remains without the replacement characters
 * must be at least MinLength bytes, so that a value of mostly invalid bytes
 * never matches every run of U+FFFD in the Report.
 */
function specificEnough(decoded: string): boolean {
  return utf8Length(decoded.replaceAll("\uFFFD", "")) >= MinLength;
}

/**
 * jsonSpelling is how Go's json.Marshal spells bytes inside a string, without
 * the quotes: each byte that is not UTF-8 becomes the escape \ufffd, the rest
 * as quoteJSONString writes it.
 */
function jsonSpelling(b: Uint8Array): string {
  let out = "";
  let start = 0;
  let i = 0;
  while (i < b.length) {
    const [r, size] = decodeRune(b, i);
    if (r === 0xfffd && size === 1) {
      out += quoteJSONString(text(b.subarray(start, i)), true).slice(1, -1);
      out += "\\ufffd";
      start = i + 1;
    }
    i += size;
  }
  return out + quoteJSONString(text(b.subarray(start)), true).slice(1, -1);
}

/** Placeholder replaces every redacted value. */
export const Placeholder = "[REDACTED]";

/** UnnamedSource names the source of a value that was registered without one. */
export const UnnamedSource = "an unnamed source";

/**
 * IdentifierTag is the redact tag that marks a field of the result set as an
 * identifier: a path, an ID, a Check or rule ID, a Service name, an image
 * reference. Values added with addTextOnly are never replaced inside such a
 * field, because an agent opens, groups and looks things up by them. Fields
 * without the tag are texts.
 */
export const IdentifierTag = "identifier";

/**
 * VocabularyTag is the redact tag that marks a field of the result set as a
 * word of a vocabulary the code owns, such as a reason code, a Check ID, a
 * tool name or an evidence kind. Such a field is never rewritten, whatever
 * value was registered and however: an agent compares it with a list, and a
 * value that merely contains the word must not change it. A field whose JSON
 * Schema fixes the value (enum, const, pattern or format) is closed without
 * the tag, see closedPaths; the tag is for the vocabularies the schema leaves
 * open.
 */
export const VocabularyTag = "vocabulary";

/**
 * WholeWordBelow is the length in UTF-8 bytes below which a text-only value
 * that looks like an ordinary word is replaced as a whole word only.
 */
export const WholeWordBelow = 8;

const lettersOnly = /^\p{L}+$/u;

/**
 * isWholeWordValue says whether a text-only value is replaced as a whole word
 * only: it is shorter than WholeWordBelow bytes and made of letters alone,
 * such as the admin of ADMIN_PASSWORD=admin, which replaced inside
 * "administrator" would garble the Report. A value with a digit or a symbol,
 * a longer value and every value of add are replaced inside longer strings
 * too: they are not words, so a secret directly after a letter, such as in
 * `-ptoken1`, must go.
 */
export function isWholeWordValue(v: string): boolean {
  return utf8Length(v) < WholeWordBelow && lettersOnly.test(v);
}

/** maxShortSources bounds the sources whose short values the Redactor counts; further ones count as one. */
const maxShortSources = 100;
/** maxShortValuesPerSource bounds the distinct short values kept per source; further ones count once each. */
const maxShortValuesPerSource = 10_000;
/** OtherShortSources is the source that the short values beyond maxShortSources count under. */
export const OtherShortSources = "other sources";

/** maxSourcesPerValue bounds the names kept for one value. */
const maxSourcesPerValue = 3;

/**
 * maxHits bounds the fields apply remembers, so a Report with a huge number of
 * rewritten fields does not grow memory without limit.
 */
const maxHits = 50000;

/**
 * Form is one spelling of a registered value and the sources of the value.
 * A raw form is a value that is not UTF-8: it has no text and is only
 * replaced in bytes.
 */
interface Form {
  text: string;
  bytes: Buffer;
  sources: string[];
  raw: boolean;
  /** wholeWord: replaced only where no letter or digit is next to it. */
  wholeWord: boolean;
}

/**
 * upperEscapes writes the hex digits of every \uXXXX escape of a JSON string
 * body in upper case, as some encoders do.
 */
function upperEscapes(body: string): string {
  return body.replace(/\\(?:u([0-9a-f]{4})|[^u])/gi, (m, hex?: string) =>
    hex === undefined ? m : "\\u" + hex.toUpperCase(),
  );
}

/** percentSpellings are the ways a value is written inside a URL. */
function percentSpellings(v: string): string[] {
  const out = [new URLSearchParams([["k", v]]).toString().slice(2)];
  try {
    out.push(encodeURIComponent(v));
  } catch {
    // A lone surrogate has no percent-encoded form; the one above has U+FFFD.
  }
  return out;
}

/**
 * valueSpellings are the spellings of a value that is UTF-8 text, as they
 * appear in documents and URLs: as is; as JSON strings write it (the way Go's
 * encoder writes it with and without HTML escaping, and the way JSON.stringify
 * writes it), each with the hex digits of its \uXXXX escapes in lower and in
 * upper case; and percent-encoded. A spelling with a \u00 escape is kept. With
 * everywhere, the standard base64 of the whole value too.
 */
function valueSpellings(v: string, everywhere: boolean): string[] {
  const out = [v];
  const bodies = [
    quoteJSONString(v, false),
    quoteJSONString(v, true),
    JSON.stringify(v),
  ].map((q) => q.slice(1, -1));
  for (const body of bodies) {
    out.push(body, upperEscapes(body));
  }
  for (const p of percentSpellings(v)) {
    out.push(p);
  }
  if (everywhere) {
    out.push(utf8Bytes(v).toString("base64"));
  }
  return out;
}

const placeholderBytes = Buffer.from(Placeholder, "utf8");

/**
 * replaceStretches returns b with each stretch (a list of start and end
 * offsets, in order) replaced by the placeholder.
 */
function replaceStretches(b: Buffer, stretches: readonly number[]): Buffer {
  const parts: Buffer[] = [];
  let at = 0;
  for (let i = 0; i < stretches.length; i += 2) {
    parts.push(b.subarray(at, stretches[i]), placeholderBytes);
    at = stretches[i + 1] ?? at;
  }
  parts.push(b.subarray(at));
  return Buffer.concat(parts);
}

/**
 * replaceInString redacts s with the matcher: one pass over its UTF-8 bytes,
 * one placeholder for each stretch of matches. A lone surrogate, which has no
 * UTF-8 bytes, is U+FFFD in the result of a string that matched.
 *
 * A value with a control or format character inside it (a zero-width space is
 * enough) is no match, but the renderer drops such a character and the value
 * reads whole again. So a text that still holds such a character after the
 * first pass is matched a second time without them, and when that finds a
 * value the text is returned without them, redacted (spec 21).
 */
function replaceInString(
  m: Matcher,
  s: string,
  note?: NoteStretch,
): [string, number] {
  if (s === "") {
    return [s, 0];
  }
  const [out, count] = replaceOnce(m, s, note);
  if (!hiddenCharacter.test(out)) {
    return [out, count];
  }
  const [flat, more] = replaceOnce(m, withoutHiddenCharacters(out), note);
  return more > 0 ? [flat, count + more] : [out, count];
}

function replaceOnce(
  m: Matcher,
  s: string,
  note?: NoteStretch,
): [string, number] {
  const b = Buffer.from(s.isWellFormed() ? s : s.toWellFormed(), "utf8");
  const stretches = m.stretches(b, note);
  if (stretches.length === 0) {
    return [s, 0];
  }
  return [
    replaceStretches(b, stretches).toString("utf8"),
    stretches.length / 2,
  ];
}

function mergeSources(a: string[], b: readonly string[]): void {
  for (const s of b) {
    if (!a.includes(s)) {
      a.push(s);
    }
  }
}

/**
 * Redactor replaces known secret values. A new one redacts nothing.
 *
 * It holds two kinds of values. A value added with add is a secret that a
 * scan or a credentials file named, and is replaced everywhere. A value added
 * with addTextOnly only looks like a secret by a rule, such as a value of a
 * .env file; it may be an ordinary word, so it is replaced in the texts of the
 * Report but not inside the fields that identify a thing (see IdentifierTag).
 * Neither kind is ever replaced inside a field with a closed vocabulary (see
 * VocabularyTag).
 *
 * Every value is registered with the name of the rule or source that found it
 * (addFrom), for the diagnostics: when the finished Report fails validation,
 * explain tells which of them rewrote the failing fields, without the values.
 */
export class Redactor {
  readonly #values = new Set<string>(); // replaced everywhere
  readonly #textOnly = new Set<string>(); // replaced outside identifier fields
  readonly #sources = new Map<string, string[]>();
  // #raw holds the values that are not UTF-8, by their bytes as Latin-1 text,
  // and #rawSources their sources. Go keeps them in strings; here they are
  // replaced everywhere bytes are, in artifacts, and in their JSON spelling.
  readonly #raw = new Map<string, Buffer>();
  readonly #rawSources = new Map<string, string[]>();
  // #everywhere and #text are the spellings of the values, longest first, so
  // a value that contains another is replaced as a whole: #everywhere is for
  // the identifier fields and has the values of add only, #text has both.
  #everywhere: Form[] = [];
  #text: Form[] = [];
  #everywhereMatcher = new Matcher([]);
  #textMatcher = new Matcher([]);
  #built = false;

  // #trail is the JSON Pointer of the field apply is in, and #hits records,
  // for each field it rewrote, the sources of the values it replaced there.
  #trail: string[] = [];
  readonly #hits = new Map<string, Set<string>>();
  readonly #sourceCount = new Map<string, number>(); // occurrences replaced per source
  // #short holds, per source, the values that named a secret but were too
  // short to register: the distinct ones, and how many beyond the cap.
  readonly #short = new Map<string, { values: Set<string>; extra: number }>();

  /**
   * add registers secrets to redact everywhere. Values shorter than MinLength
   * bytes are ignored. A value may be bytes; bytes that are not UTF-8 are
   * replaced in artifacts and in their JSON spelling, as Go replaced them.
   */
  add(...values: (string | Uint8Array)[]): void {
    this.addAllFrom(UnnamedSource, values);
  }

  /**
   * addFrom is add with the name of the rule or source that found the values,
   * such as "gitleaks" or ".npmrc". The name is shown in diagnostics, so it
   * must not contain a secret.
   */
  addFrom(source: string, ...values: (string | Uint8Array)[]): void {
    this.addAllFrom(source, values);
  }

  /**
   * addAllFrom is addFrom for a list of any length: a call that spreads a
   * list of that size overflows the stack.
   */
  addAllFrom(source: string, values: readonly (string | Uint8Array)[]): void {
    for (const value of values) {
      let v: string;
      if (typeof value === "string") {
        v = value;
      } else {
        const t = utf8Text(value);
        if (t === null) {
          this.#addRaw(source, value);
          continue;
        }
        v = t;
      }
      if (utf8Length(v) < MinLength) {
        this.noteShortSecret(source, v);
        continue;
      }
      this.#noteSource(v, source);
      if (this.#values.has(v)) {
        continue;
      }
      this.#values.add(v);
      this.#textOnly.delete(v); // the stronger claim wins
      this.#built = false;
    }
  }

  /**
   * addTextOnly registers values to redact in texts, not inside identifier
   * fields. Values shorter than MinLength bytes are ignored, and so are values
   * that add already holds.
   */
  addTextOnly(...values: string[]): void {
    this.addAllTextOnlyFrom(UnnamedSource, values);
  }

  /**
   * addTextOnlyFrom is addTextOnly with the name of the rule that found the
   * values, such as "env-secret-name (.env DB_PASSWORD)".
   */
  addTextOnlyFrom(source: string, ...values: string[]): void {
    this.addAllTextOnlyFrom(source, values);
  }

  /** addAllTextOnlyFrom is addTextOnlyFrom for a list of any length. */
  addAllTextOnlyFrom(source: string, values: readonly string[]): void {
    for (const v of values) {
      if (utf8Length(v) < MinLength) {
        continue;
      }
      this.#noteSource(v, source);
      if (this.#values.has(v) || this.#textOnly.has(v)) {
        continue;
      }
      this.#textOnly.add(v);
      this.#built = false;
    }
  }

  #noteSource(v: string, source: string, sources = this.#sources): void {
    const known = sources.get(v) ?? [];
    if (known.includes(source)) {
      return;
    }
    if (known.length < maxSourcesPerValue) {
      sources.set(v, [...known, source]);
      this.#built = false;
    }
  }

  // addRaw registers a value that is not UTF-8.
  #addRaw(source: string, value: Uint8Array): void {
    const key = Buffer.from(value).toString("latin1");
    if (value.length < MinLength) {
      this.noteShortSecret(source, key);
      return;
    }
    this.#noteSource(key, source, this.#rawSources);
    if (!this.#raw.has(key)) {
      this.#raw.set(key, Buffer.from(value));
      this.#built = false;
    }
  }

  /**
   * noteShortSecret records that a value named as a secret by the source was
   * too short to register (under MinLength bytes), so that the Report can say
   * it left it readable. Only the count per source is ever shown. An empty or
   * blank value is no secret and is not counted. add and addFrom call it for
   * the values they ignore; a caller that found a short value inside a longer
   * one, such as the password of a URL, calls it itself.
   */
  noteShortSecret(source: string, value: string): void {
    if (value.trim() === "") {
      return;
    }
    let key = source;
    if (!this.#short.has(key) && this.#short.size >= maxShortSources) {
      key = OtherShortSources;
    }
    let entry = this.#short.get(key);
    if (entry === undefined) {
      entry = { values: new Set(), extra: 0 };
      this.#short.set(key, entry);
    }
    if (entry.values.has(value)) {
      return;
    }
    if (entry.values.size >= maxShortValuesPerSource) {
      entry.extra++;
    } else {
      entry.values.add(value);
    }
  }

  /**
   * shortSecrets says, for each source, how many distinct values it named as
   * secrets that were too short to redact, sorted by source. It holds no value.
   */
  shortSecrets(): { source: string; count: number }[] {
    return [...this.#short]
      .map(([source, e]) => ({ source, count: e.values.size + e.extra }))
      .sort((a, b) =>
        Buffer.compare(Buffer.from(a.source), Buffer.from(b.source)),
      );
  }

  /** len returns the number of values the Redactor knows. */
  len(): number {
    return this.#values.size + this.#textOnly.size + this.#raw.size;
  }

  /**
   * spellings returns every spelling to replace for the values, longest first
   * by UTF-8 bytes, then in byte order: each value as is and, when it differs,
   * the way a JSON string spells it.
   */
  #spellings(...sets: [ReadonlySet<string>, boolean][]): Form[] {
    const seen = new Map<string, Form>();
    const add = (
      text: string,
      sources: readonly string[],
      raw?: Buffer,
      wholeWord = false,
    ): void => {
      const key = raw === undefined ? text : "\u0000raw\u0000" + text;
      const f = seen.get(key);
      if (f !== undefined) {
        mergeSources(f.sources, sources);
        // One value that is replaced everywhere decides for the spelling.
        f.wholeWord &&= wholeWord;
        return;
      }
      seen.set(key, {
        text: raw === undefined ? text : "",
        bytes: raw ?? utf8Bytes(text),
        sources: [...sources],
        raw: raw !== undefined,
        wholeWord,
      });
    };
    // The values that are not UTF-8 are replaced everywhere, like those of
    // add: as bytes, and in the JSON spelling, which is text.
    for (const [key, raw] of this.#raw) {
      const sources = this.#rawSources.get(key) ?? [];
      add(key, sources, raw);
      const esc = jsonSpelling(raw);
      add(esc, sources);
      add(upperEscapes(esc), sources);
      add(raw.toString("base64"), sources);
      // Go keeps the raw bytes in a string field and replaces them there.
      // Here such a value reaches a text only after decoding: as Go's
      // decoders do it (one U+FFFD per invalid byte) or as TextDecoder and
      // Buffer.toString do it (one per maximal subpart). Both spellings are
      // replaced, in texts and in artifacts built from texts, unless they are
      // mostly replacement characters and would match unrelated text.
      for (const decoded of [goString(raw), lenientUTF8.decode(raw)]) {
        if (specificEnough(decoded)) {
          add(decoded, sources);
        }
      }
    }
    for (const [values, everywhere] of sets) {
      for (const v of values) {
        const sources = this.#sources.get(v) ?? [];
        const wholeWord = !everywhere && isWholeWordValue(v);
        for (const spelling of valueSpellings(v, everywhere)) {
          add(spelling, sources, undefined, wholeWord);
        }
      }
    }
    return [...seen.values()].sort(
      (a, b) =>
        b.bytes.length - a.bytes.length || Buffer.compare(a.bytes, b.bytes),
    );
  }

  /**
   * matcher returns the Matcher of the spellings to replace in a text, or,
   * for an identifier field, only those of the values that are replaced
   * everywhere.
   */
  #matcher(identifier: boolean): Matcher {
    if (!this.#built) {
      this.#everywhere = this.#spellings([this.#values, true]);
      this.#text = this.#spellings(
        [this.#values, true],
        [this.#textOnly, false],
      );
      this.#everywhereMatcher = new Matcher(this.#everywhere);
      this.#textMatcher = new Matcher(this.#text);
      this.#built = true;
    }
    return identifier ? this.#everywhereMatcher : this.#textMatcher;
  }

  /**
   * forms returns the spellings replaced in a text, or with identifier in an
   * identifier field, longest first by bytes, then in byte order.
   */
  forms(identifier: boolean): string[] {
    this.#matcher(identifier);
    return (identifier ? this.#everywhere : this.#text).map((f) =>
      f.raw ? f.bytes.toString("latin1") : f.text,
    );
  }

  /**
   * string redacts the text s in one pass and returns the new text and the
   * number of stretches replaced: matches that overlap or touch are one
   * stretch and one placeholder.
   */
  string(s: string): [string, number] {
    return replaceInString(this.#matcher(false), s);
  }

  /** bytes redacts b the same way. It returns b itself when nothing matched. */
  bytes(b: Uint8Array): [Uint8Array, number] {
    return this.#bytes(b);
  }

  #bytes(b: Uint8Array, note?: NoteStretch): [Uint8Array, number] {
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    const stretches = this.#matcher(false).stretches(buf, note);
    return stretches.length === 0
      ? [b, 0]
      : [replaceStretches(buf, stretches), stretches.length / 2];
  }

  /**
   * apply redacts every string of the result set, whatever the field, and the
   * content of every artifact. Artifacts that changed get redacted set. It
   * returns the number of stretches replaced.
   *
   * Fields with a closed vocabulary are not touched, whatever value was
   * registered and with whichever of add and addTextOnly: every string field
   * whose JSON Schema fixes the value with an enum, a const, a pattern or a
   * format (closedPaths), such as path_base and the Execution status; and the
   * fields tagged VocabularyTag. A value must never turn one of them into
   * something the schema or a consumer rejects.
   */
  apply(s: ResultSet): number {
    let n = this.applyFields(s);
    for (const a of s.artifacts) {
      n += this.applyArtifact(a);
    }
    return n;
  }

  /**
   * applyFields redacts every string of the result set, whatever the field,
   * as apply does, and leaves the content of the artifacts to applyArtifact.
   * It returns the number of stretches replaced. It notes each changed field
   * on the set's own object (replaced.ts): a copy of that object made before
   * finalize loses the note, and `redacted` of the artifact then reads false.
   */
  applyFields(s: ResultSet): number {
    if (this.len() === 0) {
      return 0;
    }
    this.#trail = [];
    return this.#walkObject(
      s as unknown as Record<string, unknown>,
      ReportShape.fields,
      false,
      "",
    );
  }

  /**
   * applyArtifact redacts the content of one artifact; a changed one gets
   * redacted set. It returns the number of stretches replaced.
   *
   * An artifact with a cap (maxBytes) that is longer than the cap plus the
   * longest spelling to replace is first cut to that length, so that the
   * work and the memory of redaction do not depend on what the tool printed;
   * uncutBytes keeps the length it had, for the note of finalize. What is
   * kept afterwards is the text up to the cap, extended to the end of a match
   * that straddles it: every match that starts before the cap lies whole
   * inside the bounded text and is replaced whole, and nothing that starts
   * at or after the cap is kept, so no fragment of a spelling that the bound
   * cut off is left at the end of the text.
   */
  applyArtifact(a: Artifact): number {
    if (a.content === null || this.len() === 0) {
      return 0;
    }
    const max = a.maxBytes;
    if (max === undefined) {
      return this.#applyWhole(a);
    }
    const window = max + this.#longestSpelling();
    if (a.content.length <= window) {
      return this.#applyWhole(a);
    }
    const buf = Buffer.from(a.content.buffer, a.content.byteOffset, window);
    const noted: (readonly string[])[] = [];
    const stretches = this.#matcher(false).stretches(buf, (sources) => {
      noted.push(sources);
    });
    // The cut is at a character, as that of finalize.
    let end = max;
    while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
      end--;
    }
    let kept = 0;
    while (kept * 2 < stretches.length && (stretches[kept * 2] ?? 0) < end) {
      end = Math.max(end, stretches[kept * 2 + 1] ?? 0);
      kept++;
    }
    a.uncutBytes = a.content.length;
    a.content = replaceStretches(
      buf.subarray(0, end),
      stretches.slice(0, kept * 2),
    );
    for (const sources of noted.slice(0, kept)) {
      this.#countSources(sources);
    }
    if (kept > 0) {
      a.redacted = true;
    }
    return kept;
  }

  #applyWhole(a: Artifact): number {
    if (a.content === null) {
      return 0;
    }
    const [out, c] = this.#bytes(a.content, this.#countSources);
    if (c > 0) {
      a.content = out;
      a.redacted = true;
    }
    return c;
  }

  /** #longestSpelling is the length in bytes of the longest spelling to replace in a text. */
  #longestSpelling(): number {
    this.#matcher(false);
    return this.#text[0]?.bytes.length ?? 0;
  }

  /**
   * explain says, for the problems found when the finished Report was
   * validated, which of them redaction caused. A problem that starts with a
   * JSON Pointer ("/findings/0/locations/0/path_base: value must be ...")
   * names a field; the lines name the fields apply rewrote and the rules or
   * sources that registered the values it replaced there, and the fields it
   * did not rewrite. Problems of one field in many array elements make one
   * line. A final line lists every rule that replaced something. No line
   * contains a value.
   *
   * It returns nothing when the Redactor holds no values or the problems name
   * no field.
   */
  explain(problems: readonly string[]): string[] {
    if (this.len() === 0) {
      return [];
    }
    return explain(this.#hits, this.#sourceCount, problems);
  }

  // countSources counts one replaced stretch for each source in it.
  readonly #countSources = (sources: readonly string[]): void => {
    for (const s of sources.length === 0 ? [UnnamedSource] : sources) {
      this.#sourceCount.set(s, (this.#sourceCount.get(s) ?? 0) + 1);
    }
  };

  /** noteHit records that the field at the current trail was rewritten. */
  readonly #noteHit = (sources: readonly string[]): void => {
    this.#countSources(sources);
    const ptr = "/" + this.#trail.join("/");
    let set = this.#hits.get(ptr);
    if (set === undefined) {
      if (this.#hits.size >= maxHits) {
        return;
      }
      set = new Set();
      this.#hits.set(ptr, set);
    }
    for (const s of sources.length === 0 ? [UnnamedSource] : sources) {
      set.add(s);
    }
  };

  // The walk follows the shapes, which are what Go's struct declarations and
  // tags were. Go's walk also skipped strings of a named type (the Execution
  // status and the other enumerations); every such field is closed by the
  // schema as well, which the tests check.

  #walkObject(
    obj: Record<string, unknown>,
    fields: readonly Field[],
    identifier: boolean,
    path: string,
  ): number {
    let n = 0;
    for (const f of fields) {
      const child = path === "" ? f.key : `${path}.${f.key}`;
      if (closedField(child, f.redact)) {
        continue;
      }
      this.#trail.push(f.key);
      const here = this.#walk(
        obj,
        f.key,
        f.shape,
        identifier || f.redact === IdentifierTag,
        child,
      );
      if (here > 0) {
        // The artifacts built later from this text (full-text Evidence, passed
        // tests) take their redacted flag from this note, not from the word
        // "[REDACTED]", which a project can write itself.
        noteReplaced(obj, f.key);
      }
      n += here;
      this.#trail.pop();
    }
    return n;
  }

  // walk redacts the plain strings reachable from owner[key], in place.
  // identifier says that the value is, or sits inside, a field tagged as an
  // identifier, and path is the dotted JSON path without array indexes.
  #walk(
    owner: Record<string, unknown> | unknown[],
    key: string | number,
    shape: Shape,
    identifier: boolean,
    path: string,
  ): number {
    const v = (owner as Record<string | number, unknown>)[key];
    switch (shape.kind) {
      case "string": {
        if (typeof v !== "string") {
          return 0;
        }
        const [out, c] = replaceInString(
          this.#matcher(identifier),
          v,
          this.#noteHit,
        );
        if (c > 0) {
          (owner as Record<string | number, unknown>)[key] = out;
        }
        return c;
      }
      case "nullable":
        return v === null || v === undefined
          ? 0
          : this.#walk(owner, key, shape.of, identifier, path);
      case "array": {
        if (!Array.isArray(v)) {
          return 0;
        }
        const items: unknown[] = v;
        let n = 0;
        for (let i = 0; i < items.length; i++) {
          this.#trail.push(String(i));
          n += this.#walk(items, i, shape.of, identifier, path);
          this.#trail.pop();
        }
        return n;
      }
      case "object":
        return typeof v === "object" && v !== null
          ? this.#walkObject(
              v as Record<string, unknown>,
              shape.fields,
              identifier,
              path,
            )
          : 0;
      default:
        return 0; // numbers, booleans and times hold no text
    }
  }
}

/** newRedactor returns an empty Redactor. */
export function newRedactor(): Redactor {
  return new Redactor();
}

/**
 * closedField says whether a field of the result set holds a closed
 * vocabulary or a fixed shape, so that no registered value may rewrite it.
 * path is the dotted JSON path of the field and tag its redact tag.
 */
export function closedField(path: string, tag: string | undefined): boolean {
  return tag === VocabularyTag || closedPaths().has(path);
}
