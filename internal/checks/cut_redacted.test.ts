import assert from "node:assert/strict";
import { test } from "node:test";

import { newRedactor, type Redactor } from "../redact/redact.ts";
import {
  redacted,
  redactedCutBytes,
  redactedLastBytes,
  redactedOneLine,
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
