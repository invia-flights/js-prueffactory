import assert from "node:assert/strict";
import { test } from "node:test";

import { newRedactor, type Redactor } from "../redact/redact.ts";
import {
  redacted,
  redactedCutBytes,
  redactedLastBytes,
  redactedErrorText,
  redactedOneLine,
  redactedQuotedTitle,
  redactedShorten,
  redactedTail,
} from "./cut_redacted.ts";

// Values from an alphabet that the filler and the placeholder do not use, so
// that a window of a value found in a result can only come from the value.
const alphabet = 'qzkxj0123456789-_€"\\<>&';

// next is a small deterministic generator: the test needs no random seed.
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state;
  };
}

function valueFrom(next: () => number, length: number): string {
  const chars = Array.from(alphabet);
  let v = "";
  for (let i = 0; i < length; i++) {
    v += chars[next() % chars.length] ?? "q";
  }
  return v;
}

// windows are the runs of four bytes of a value.
function windows(value: string): Buffer[] {
  const b = Buffer.from(value, "utf8");
  const out: Buffer[] = [];
  for (let i = 0; i + 4 <= b.length; i++) {
    out.push(b.subarray(i, i + 4));
  }
  return out;
}

type Helper = (r: Redactor, s: string, n: number) => string;

const helpers: [string, Helper][] = [
  ["redactedCutBytes", redactedCutBytes],
  ["redactedShorten", redactedShorten],
  ["redactedLastBytes", redactedLastBytes],
  ["redactedTail", redactedTail],
  ["redactedOneLine", redactedOneLine],
];

test("redacting and then cutting at every offset leaves no fragment of 4 bytes of a registered value", () => {
  const next = generator(7);
  for (let i = 0; i < 24; i++) {
    const value = valueFrom(next, 8 + (next() % 20));
    const r = newRedactor();
    // Both kinds of value: replaced everywhere, and replaced in texts only.
    if (i % 2 === 0) {
      r.add(value);
    } else {
      r.addTextOnly(value);
    }
    const text = `ab ab ${filler(i)}${value} cd. ${filler(7 - (i % 5))}`;
    const size = Buffer.byteLength(text);
    for (const [name, helper] of helpers) {
      for (let n = 0; n <= size + 3; n++) {
        const got = Buffer.from(helper(r, text, n), "utf8");
        for (const w of windows(value)) {
          assert.ok(
            !got.includes(w),
            `${name}(${String(n)}) of a text with the value ${JSON.stringify(value)} keeps ${JSON.stringify(w.toString())}: ${got.toString()}`,
          );
        }
      }
    }
  }
});

function filler(n: number): string {
  return "ab ".repeat(n);
}

test("a cut that keeps the part around the value still shows the placeholder", () => {
  const r = newRedactor();
  r.add("sk_prod_abcdefgh");
  const text = "token is sk_prod_abcdefgh, keep it safe";
  assert.equal(redactedTail(r, text, 100), "token is [REDACTED], keep it safe");
  assert.equal(redactedCutBytes(r, text, 14), "token is [REDA");
  assert.equal(redactedShorten(r, text, 12), "token is [RE...");
  assert.equal(
    redactedOneLine(r, "a\n  sk_prod_abcdefgh\tb", 100),
    "a [REDACTED] b",
  );
  assert.equal(redacted(r, text), "token is [REDACTED], keep it safe");
});

test("a text without a known value is cut as the plain helpers cut it", () => {
  const r = newRedactor();
  assert.equal(redactedTail(r, "  abcdef  ", 3), "...def");
  assert.equal(redactedShorten(r, "abcdef", 3), "abc...");
  assert.equal(redactedLastBytes(r, "aäb", 2), "b");
});

test("the helpers cannot be called without a Redactor", () => {
  assert.throws(() =>
    // @ts-expect-error a Redactor is required
    redactedTail("sk_prod_abcdefgh", 10),
  );
  assert.throws(() =>
    // @ts-expect-error a Redactor is required
    redactedShorten(undefined, "text", 10),
  );
});

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

test("a quoted title is one code span on one line, without format characters", () => {
  const r = newRedactor();
  assert.equal(
    redactedQuotedTitle(r, "adds\r\n## Heading\u202e and\u200b more"),
    "`adds ## Heading and more`",
  );
  assert.equal(redactedQuotedTitle(r, "uses `tick`"), "`` uses `tick` ``");
  assert.equal(redactedQuotedTitle(r, ""), "");
});

test("a quoted title is cut so that the span, its delimiters included, fits", () => {
  const r = newRedactor();
  const long = redactedQuotedTitle(r, "word ".repeat(200));
  assert.ok(bytes(long) <= 200, String(bytes(long)));
  assert.ok(long.endsWith("...`"), long);
  const smaller = redactedQuotedTitle(r, "word ".repeat(200), 100);
  assert.ok(bytes(smaller) <= 100, String(bytes(smaller)));
  // A long run of backticks makes a long delimiter, so less text fits.
  for (const n of [1, 40, 150, 300]) {
    const span = redactedQuotedTitle(r, "`".repeat(n) + " tail");
    assert.ok(bytes(span) <= 200, `${String(n)}: ${String(bytes(span))}`);
    assert.ok(span.startsWith("`"), span);
  }
  // A cut never ends inside a character.
  const wide = redactedQuotedTitle(r, "\u00e4".repeat(300));
  assert.ok(bytes(wide) <= 200 && !wide.includes("\ufffd"), wide);
});

test("a quoted title and an error text hide a known value before they cut", () => {
  const r = newRedactor();
  r.add("sk_prod_abcdefgh");
  const title = "x ".repeat(90) + "sk_prod_abcdefgh";
  assert.ok(!redactedQuotedTitle(r, title).includes("sk_prod"));
  assert.ok(!redactedQuotedTitle(r, title).includes("abcd"));
  const err = "e ".repeat(198) + "sk_prod_abcdefgh";
  assert.ok(!redactedErrorText(r, err, 400).includes("sk_prod"));
});

test("an error text is one line, cleaned, and at most 500 bytes", () => {
  const r = newRedactor();
  assert.equal(
    redactedErrorText(r, "expected\n  3 \u202eto\u0007 equal 4", 400),
    "expected 3 to equal 4",
  );
  const cut = redactedErrorText(r, "x".repeat(120_000), 400);
  assert.equal(cut, "x".repeat(400) + "...");
  assert.ok(bytes(redactedErrorText(r, "x".repeat(900), 900)) <= 500);
});

test("a known value with a zero-width or a control character inside it is not joined again by any helper", () => {
  const r = newRedactor();
  r.add("sk_prod_abcdefgh");
  for (const hidden of ["\u200b", "\u202e", "\u0007", "\u001b", "\u200d"]) {
    const text = `token sk_prod_ab${hidden}cdefgh end`;
    const all: [string, string][] = [
      ["redacted", redacted(r, text)],
      ["redactedCutBytes", redactedCutBytes(r, text, 100)],
      ["redactedShorten", redactedShorten(r, text, 100)],
      ["redactedLastBytes", redactedLastBytes(r, text, 100)],
      ["redactedTail", redactedTail(r, text, 100)],
      ["redactedOneLine", redactedOneLine(r, text, 100)],
      ["redactedQuotedTitle", redactedQuotedTitle(r, text)],
      ["redactedErrorText", redactedErrorText(r, text, 100)],
    ];
    for (const [name, got] of all) {
      const joined = got.replace(/[\p{Cc}\p{Cf}]/gu, "");
      assert.ok(
        !joined.includes("sk_prod") && !joined.includes("cdefgh"),
        `${name} with ${JSON.stringify(hidden)}: ${JSON.stringify(got)}`,
      );
      assert.ok(got.includes("[REDACTED]"), `${name}: ${JSON.stringify(got)}`);
    }
  }
  // Text without a hidden character, and one without a known value, stays.
  assert.equal(redacted(r, "plain\ttext\n"), "plain\ttext\n");
  assert.equal(redacted(r, "a\u200bb"), "a\u200bb");
});
