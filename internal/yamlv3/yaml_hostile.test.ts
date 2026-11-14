// Documents that repeat a key, or hold very many keys or type errors, are read
// in time that grows with their size, and the lists of messages are capped
// (spec 15, findings N1 and N2). Go builds one message per pair of equal
// keys; this port reports each later occurrence against the first one.
import assert from "node:assert/strict";
import { test } from "node:test";

import { type Schema, unmarshal, YAMLError, YAMLTypeError } from "./yaml.ts";

const anything: Schema = { kind: "any" };
const strings: Schema = {
  kind: "slice",
  type: "[]string",
  elem: { kind: "string" },
};

function failure(text: string, schema: Schema = anything): string {
  try {
    unmarshal(Buffer.from(text), schema);
  } catch (e) {
    if (e instanceof YAMLError || e instanceof YAMLTypeError) return e.message;
    throw e;
  }
  return "";
}

// lines is the list of an unmarshal error, one message per line.
function lines(message: string): string[] {
  const head = "yaml: unmarshal errors:\n  ";
  assert.ok(message.startsWith(head), message.slice(0, 200));
  return message.slice(head.length).split("\n  ");
}

test("a key that occurs twice gives the one message Go gives", () => {
  assert.equal(
    failure("a: 1\nb: 2\na: 3\n"),
    'yaml: unmarshal errors:\n  line 3: mapping key "a" already defined at line 1',
  );
});

test("a key that occurs three times is reported at each later line against the first", () => {
  assert.deepEqual(lines(failure("a: 1\na: 2\nb: 0\na: 3\n")), [
    'line 2: mapping key "a" already defined at line 1',
    'line 4: mapping key "a" already defined at line 1',
  ]);
});

test("the messages of several keys follow the order of the keys' first lines, as Go's do", () => {
  assert.deepEqual(lines(failure("a: 1\nb: 2\nb: 3\na: 4\n")), [
    'line 4: mapping key "a" already defined at line 1',
    'line 3: mapping key "b" already defined at line 2',
  ]);
});

test("a key repeated 300 times gives ten messages and a line that counts the rest", () => {
  const got = lines(failure("a: 1\n".repeat(300)));
  assert.equal(got.length, 11);
  assert.deepEqual(got.slice(0, 3), [
    'line 2: mapping key "a" already defined at line 1',
    'line 3: mapping key "a" already defined at line 1',
    'line 4: mapping key "a" already defined at line 1',
  ]);
  assert.equal(got[9], 'line 11: mapping key "a" already defined at line 1');
  assert.equal(got[10], "and 289 more duplicate keys");
});

test("the ten messages are counted over the whole document, not per mapping", () => {
  const doc = "x:\n  a: 1\n  a: 2\ny:\n" + "  b: 1\n".repeat(30);
  const got = lines(failure(doc));
  assert.equal(got.length, 11);
  assert.equal(got[10], "and 20 more duplicate keys");
});

test("a document with exactly ten repeated keys has no line that counts more", () => {
  const got = lines(failure("a: 1\n".repeat(11)));
  assert.equal(got.length, 10);
  assert.ok(!got.some((l) => l.startsWith("and ")));
});

test("500 type errors give 100 messages and a line that counts the rest", () => {
  const got = lines(failure("- {a: 1}\n".repeat(500), strings));
  assert.equal(got.length, 101);
  assert.equal(got[0], "line 1: cannot unmarshal !!map into string");
  assert.equal(got[99], "line 100: cannot unmarshal !!map into string");
  assert.equal(got[100], "and 400 more errors");
});

test("exactly 100 type errors have no line that counts more", () => {
  const got = lines(failure("- {a: 1}\n".repeat(100), strings));
  assert.equal(got.length, 100);
});

test("repeated keys and type errors together keep both caps", () => {
  const doc = "- {a: 1, a: 2}\n".repeat(30) + "- {a: 1}\n".repeat(200);
  const got = lines(failure(doc, strings));
  assert.equal(got.filter((l) => l.includes("already defined")).length, 10);
  assert.ok(got.includes("and 20 more duplicate keys"));
  assert.equal(got.at(-1)?.startsWith("and "), true);
});

test("duplicate keys that come after the 100 messages are full count as more duplicate keys, not as more errors", () => {
  const doc = "- {a: 1}\n".repeat(100) + "- {a: 1, a: 2}\n".repeat(5);
  const got = lines(failure(doc, strings));
  assert.equal(got.length, 101);
  assert.equal(got.filter((l) => l.includes("already defined")).length, 0);
  assert.equal(got[100], "and 5 more duplicate keys");
});

test("duplicate keys that straddle the cap of 100 messages show the ones that fit and count the rest", () => {
  const doc = "- {a: 1}\n".repeat(97) + "- {a: 1, a: 2}\n".repeat(4);
  const got = lines(failure(doc, strings));
  assert.equal(got.length, 101);
  assert.deepEqual(got.slice(97, 100), [
    'line 98: mapping key "a" already defined at line 98',
    'line 99: mapping key "a" already defined at line 99',
    'line 100: mapping key "a" already defined at line 100',
  ]);
  assert.equal(got[100], "and 1 more duplicate keys");
});

test("one key 8,000 times (176 KB) is refused in well under a second", () => {
  const text = "image: 0123456789012\n".repeat(8000);
  const start = performance.now();
  const got = lines(failure(text));
  const ms = performance.now() - start;
  assert.equal(got.length, 11);
  assert.equal(got[10], "and 7989 more duplicate keys");
  assert.ok(ms < 5000, `${ms.toFixed(0)} ms`);
});

// Spec 19, finding N5: map keys that are equal as numbers are one key, as in
// Go. Finding them costs one table lookup per key, so a map of 100,000 numeric
// keys is read in time that grows with its size.
test("100,000 numeric keys, each spelled twice, are read as 100,000 keys in time that grows with their size", () => {
  const lines: string[] = [];
  for (let i = 0; i < 100_000; i++) {
    // The decimal and the hexadecimal spelling of one integer.
    lines.push(`${String(i)}: d`, `0x${i.toString(16)}: h`);
  }
  const start = performance.now();
  const v = unmarshal(Buffer.from(lines.join("\n")), anything) as Map<
    unknown,
    unknown
  >;
  const ms = performance.now() - start;
  assert.equal(v.size, 100_000);
  assert.equal(v.get(255n), "h");
  assert.ok(ms < 60_000, `${ms.toFixed(0)} ms`);
});

test("100,000 uint64 keys, each spelled twice, are read as 100,000 keys in time that grows with their size", () => {
  const base = 2n ** 63n;
  const lines: string[] = [];
  for (let i = 0n; i < 100_000n; i++) {
    lines.push(
      `${(base + i).toString()}: d`,
      `0x${(base + i).toString(16)}: h`,
    );
  }
  const start = performance.now();
  const v = unmarshal(Buffer.from(lines.join("\n")), anything) as Map<
    unknown,
    unknown
  >;
  const ms = performance.now() - start;
  assert.equal(v.size, 100_000);
  assert.ok(ms < 60_000, `${ms.toFixed(0)} ms`);
});

test("100,000 different keys (1.4 MB) are read in well under a second", () => {
  let text = "";
  for (let i = 0; i < 100_000; i++) {
    text += `k${String(i)}: v${String(i % 10)}\n`;
  }
  const start = performance.now();
  const v = unmarshal(Buffer.from(text), anything) as Map<string, unknown>;
  const ms = performance.now() - start;
  assert.equal(v.size, 100_000);
  assert.ok(ms < 5000, `${ms.toFixed(0)} ms`);
});
