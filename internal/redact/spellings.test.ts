// Spec 21 (secrets and containment), findings S3, S9 and S10: the spelling of
// a secret does not decide whether it leaks, overlapping values leave no tail,
// and the work does not grow with the number of values.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { marshal } from "../gocompat/json.ts";
import { ReportShape, type Set as ResultSet } from "../resultset/types.ts";
import {
  newArtifact,
  newFinding,
  newLocation,
  newSet,
} from "../resultset/zero.ts";
import { newRedactor, Placeholder } from "./redact.ts";
import { referenceRedact } from "./reference.testutil.ts";

/** random is a small seeded generator, so that a failing case can be rerun. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The characters of a hostile value: letters, quotes, backslashes, the three
// that an HTML-escaping encoder rewrites, control characters, the line
// separators JSON writers escape and text outside ASCII.
const alphabet = [
  ..."abcdefghijkl0123456789".split(""),
  '"',
  "\\",
  "<",
  ">",
  "&",
  "\u0001",
  "\u0007",
  "\u001f",
  "\n",
  "\t",
  "\u2028",
  "\u00e9",
  "\u65e5",
  "\u{1F600}",
];

function generateValue(rand: () => number): string {
  let v = "";
  const length = 4 + Math.floor(rand() * 12);
  for (let i = 0; i < length; i++) {
    v += alphabet[Math.floor(rand() * alphabet.length)] ?? "a";
  }
  return v;
}

/** upperHex writes the hex digits of the \uXXXX escapes of a JSON text in upper case. */
function upperHex(json: string): string {
  return json.replace(
    /\\u([0-9a-f]{4})/g,
    (_, h: string) => "\\u" + h.toUpperCase(),
  );
}

/** htmlEscape is what an encoder with HTML escaping does to a JSON text. */
function htmlEscape(json: string): string {
  return json.replace(/[<>&\u2028\u2029]/g, (c) => {
    const hex = c.charCodeAt(0).toString(16).padStart(4, "0");
    return "\\u" + hex;
  });
}

function text(b: Uint8Array): string {
  return Buffer.from(b).toString("utf8");
}

describe("the spelling of a value does not decide whether it leaks", () => {
  test("a value with a quote, an ampersand and angle brackets in a document written by JSON.stringify", () => {
    const value = 'p@ss"w&rd<1234>';
    const r = newRedactor();
    r.add(value);
    const document = JSON.stringify({ password: value, user: "ann" });
    const [out, n] = r.bytes(Buffer.from(document));
    assert.equal(text(out), '{"password":"[REDACTED]","user":"ann"}');
    assert.equal(n, 1);
  });

  test("the same value in a document written with HTML escaping", () => {
    const value = 'p@ss"w&rd<1234>';
    const r = newRedactor();
    r.add(value);
    const document = '{"password":"p@ss\\"w\\u0026rd\\u003c1234\\u003e"}';
    assert.deepEqual(r.bytes(Buffer.from(document)), [
      Buffer.from('{"password":"[REDACTED]"}'),
      1,
    ]);
  });

  test("whatever the generated value is, no encoding of it survives", () => {
    const rand = random(21);
    for (let i = 0; i < 300; i++) {
      const value = generateValue(rand);
      const r = newRedactor();
      r.add(value);
      const json = JSON.stringify(value);
      for (const encoded of [
        json,
        upperHex(json),
        htmlEscape(json),
        upperHex(htmlEscape(json)),
      ]) {
        const document = '{"K":' + encoded + "}";
        const [out, n] = r.bytes(Buffer.from(document));
        assert.ok(
          !text(out).includes(encoded.slice(1, -1)),
          `${JSON.stringify(value)} survives as ${encoded}`,
        );
        assert.ok(n >= 1, JSON.stringify(value));
        const [reference, runs] = referenceRedact(
          Buffer.from(document),
          r.forms(true).map((f) => Buffer.from(f)),
        );
        assert.equal(text(out), text(reference), encoded);
        assert.equal(n, runs, encoded);
      }
    }
  });

  test("a string redacted before it is encoded leaves nothing for the encoder to write", () => {
    const value = 'p@ss"w&rd<1234>';
    const r = newRedactor();
    r.add(value);
    const set: ResultSet = newSet({
      findings: [
        newFinding({
          id: "f1",
          message: "the password is " + value,
          locations: [newLocation({ path: "src/" + value })],
        }),
      ],
    });
    assert.equal(r.apply(set), 2);
    for (const escapeHTML of [true, false]) {
      const json = marshal(set, ReportShape, { indent: "  ", escapeHTML });
      assert.ok(!json.includes("w&rd"), "plain");
      assert.ok(!json.includes("w\\u0026rd"), "HTML-escaped");
      assert.ok(!json.includes("1234"), "the digits");
      assert.ok(json.includes("the password is [REDACTED]"));
    }
  });
});

describe("a value in the other forms a program writes it in", () => {
  test("percent-encoded inside a URL", () => {
    const r = newRedactor();
    r.add("p@ss w&rd/1234");
    const url = (token: string) =>
      `https://registry.example.invalid/cb?token=${token}&next=%2Fhome`;
    for (const encoded of [
      encodeURIComponent("p@ss w&rd/1234"), // p%40ss%20w%26rd%2F1234
      "p%40ss+w%26rd%2F1234", // a form encoder writes a space as +
    ]) {
      assert.deepEqual(r.string(url(encoded)), [url(Placeholder), 1], encoded);
    }
  });

  test("as standard base64 when the value is replaced everywhere", () => {
    const value = "s3cret-value-1";
    const r = newRedactor();
    r.add(value);
    const header = (b64: string) => `Authorization: Basic ${b64}\n`;
    const b64 = Buffer.from(value).toString("base64");
    assert.deepEqual(r.bytes(Buffer.from(header(b64))), [
      Buffer.from(header(Placeholder)),
      1,
    ]);
  });

  test("not as base64 when the value is replaced in texts only", () => {
    const value = "s3cret-value-1";
    const r = newRedactor();
    r.addTextOnly(value);
    const header = `Authorization: Basic ${Buffer.from(value).toString("base64")}\n`;
    assert.deepEqual(r.string(header), [header, 0]);
    assert.deepEqual(r.string(`value ${value}`), [`value ${Placeholder}`, 1]);
  });
});

describe("overlapping and touching values", () => {
  test("two values that overlap leave no tail", () => {
    const r = newRedactor();
    r.add("abcdefgh", "efghijkl");
    assert.deepEqual(r.string("abcdefghijkl"), [Placeholder, 1]);
    assert.deepEqual(r.bytes(Buffer.from("x abcdefghijkl y")), [
      Buffer.from(`x ${Placeholder} y`),
      1,
    ]);
  });

  test("two values that touch are one stretch, in a Report and in an artifact", () => {
    const r = newRedactor();
    r.add("abcdefgh", "ijklmnop");
    const set = newSet({
      findings: [newFinding({ id: "f1", message: "[abcdefghijklmnop]" })],
      artifacts: [
        newArtifact({
          id: "a1",
          path: "artifacts/a.txt",
          content: Buffer.from("ijklmnopabcdefgh"),
        }),
      ],
    });
    assert.equal(r.apply(set), 2);
    assert.equal(set.findings[0]?.message, "[[REDACTED]]");
    assert.equal(
      text(set.artifacts[0]?.content ?? new Uint8Array()),
      Placeholder,
    );
  });

  test("a value inside another value, and values that share a suffix and a prefix", () => {
    const r = newRedactor();
    r.add("needle-in", "needle-in-a-haystack", "a-haystack-x", "stack-x");
    assert.deepEqual(r.string("[needle-in-a-haystack-x]"), [
      "[" + Placeholder + "]",
      1,
    ]);
  });

  test("generated overlapping or touching values leave no byte of either", () => {
    const rand = random(7);
    const letters = "abcXYZ0123456789".split("");
    for (let i = 0; i < 300; i++) {
      let base = "";
      const length = 10 + Math.floor(rand() * 20);
      for (let j = 0; j < length; j++) {
        base += letters[Math.floor(rand() * letters.length)] ?? "a";
      }
      // The first value ends at cut2, the second starts at cut1: they overlap
      // when cut1 < cut2 and touch when they are equal.
      const cut2 = 5 + Math.floor(rand() * (length - 9));
      const cut1 = 4 + Math.floor(rand() * (cut2 - 3));
      const first = base.slice(0, cut2);
      const second = base.slice(cut1);
      assert.ok(first.length >= 4 && second.length >= 4);
      const r = newRedactor();
      r.add(first, second);
      const around = (s: string) => `..${s}..`;
      assert.deepEqual(
        r.string(around(base)),
        [around(Placeholder), 1],
        `${first} + ${second} in ${base}`,
      );
      assert.deepEqual(
        r.bytes(Buffer.from(around(base))),
        [Buffer.from(around(Placeholder)), 1],
        `${first} + ${second} in ${base}`,
      );
    }
  });
});

describe("strings with a lone surrogate", () => {
  test("a string that matched has U+FFFD where the surrogate was, one that did not stays", () => {
    const r = newRedactor();
    r.add("secret-value");
    assert.deepEqual(r.string("\ud800 secret-value"), [
      "\ufffd " + Placeholder,
      1,
    ]);
    // A value with a lone surrogate has no percent-encoded spelling of its
    // own; registering it does not fail and it is found as U+FFFD.
    const odd = newRedactor();
    odd.add("ab\ud800cdef");
    assert.deepEqual(odd.string("x ab\ud800cdef"), ["x " + Placeholder, 1]);
    const clean = "\ud800 nothing";
    assert.equal(r.string(clean)[0], clean);
  });
});

describe("many values on a large artifact", () => {
  test("5,000 values on 50 MiB of artifact data are replaced in one pass", (t) => {
    const rand = random(5000);
    const word = () => {
      let s = "";
      for (let i = 0; i < 24; i++) {
        s += "abcdefghijklmnopqrstuvwxyz0123456789".charAt(
          Math.floor(rand() * 36),
        );
      }
      return s;
    };
    const values: string[] = [];
    for (let i = 0; i < 5000; i++) {
      values.push("sk_prod_" + word());
    }
    const r = newRedactor();
    r.add(...values);

    // 50 MiB of log lines that look a little like the values (they share the
    // prefix) and hold a few of the real ones.
    const block = Buffer.alloc(64 * 1024);
    for (let i = 0; i < block.length; i++) {
      block[i] = rand() < 0.02 ? 10 : 97 + Math.floor(rand() * 26);
    }
    const planted = new Set<string>();
    const artifacts = [];
    for (let a = 0; a < 5; a++) {
      const content = Buffer.alloc(10 * 1024 * 1024);
      for (let at = 0; at < content.length; at += block.length) {
        block.copy(content, at, 0, Math.min(block.length, content.length - at));
      }
      for (let k = 0; k < 40; k++) {
        const v = values[Math.floor(rand() * values.length)] ?? "";
        planted.add(v);
        content.write(
          `key=${v} sk_prod_x\n`,
          Math.floor(rand() * (content.length - 100)),
        );
      }
      artifacts.push(
        newArtifact({
          id: `a${String(a)}`,
          path: `artifacts/${String(a)}.log`,
          content,
        }),
      );
    }
    const set = newSet({ artifacts });

    const started = performance.now();
    const n = r.apply(set);
    const seconds = (performance.now() - started) / 1000;

    assert.ok(n >= 5 * 40 - 10, `${String(n)} replacements`);
    for (const a of set.artifacts) {
      const out = Buffer.from(a.content ?? []);
      assert.ok(a.redacted);
      for (const v of planted) {
        assert.ok(!out.includes(v), "a planted value survived");
      }
    }
    // A pass per spelling took more than a minute on a developer laptop; one
    // pass takes a few seconds. The bound leaves room for a loaded machine.
    t.diagnostic(`${seconds.toFixed(2)} s`);
    assert.ok(
      seconds < 25,
      `${seconds.toFixed(1)} s for 50 MiB and 5,000 values`,
    );
  });
});
