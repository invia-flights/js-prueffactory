// The two printers that render a decoded value for a message, the text of an
// invalid map key and fmt.Sprint of a value, stop at 20 levels and at 200
// bytes and end in "...". The cases of go-oracle-errors.json that printed a
// longer key were dropped when this limit came in (spec 15, finding N4); the
// cases here state the new texts themselves.
import assert from "node:assert/strict";
import { test } from "node:test";

import { sprint, unmarshal, YAMLError, YAMLTypeError } from "./yaml.ts";

function errorOf(text: string): string {
  try {
    unmarshal(Buffer.from(text, "utf8"), { kind: "any" });
  } catch (e) {
    if (e instanceof YAMLError || e instanceof YAMLTypeError) return e.message;
    throw e;
  }
  return "";
}

test("an invalid map key of 40 nested sequences prints its first 200 bytes and ...", () => {
  const text = `? ${"[".repeat(40)}${"]".repeat(40)}\n: 1\n`;

  // "[]interface {}{" is 15 bytes: 13 of them and 5 bytes of the 14th.
  assert.equal(
    errorOf(text),
    "yaml: invalid map key: " + "[]interface {}{".repeat(13) + "[]int...",
  );
});

test("an invalid map key of a long mapping prints its first 200 bytes and ...", () => {
  const text = `? {a: ${"b".repeat(300)}}\n: 1\n`;

  const want =
    "yaml: invalid map key: " +
    `map[string]interface {}{"a":"${"b".repeat(300)}"}`.slice(0, 200) +
    "...";
  assert.equal(errorOf(text), want);
});

test("an invalid map key that fits in 200 bytes prints in full", () => {
  assert.equal(
    errorOf("? [a, {b: 1}]\n: 1\n"),
    'yaml: invalid map key: []interface {}{"a", map[string]interface {}{"b":1}}',
  );
});

test("a sequence that nests 20 levels prints in full and one that nests 21 stops", () => {
  const nested = (levels: number): unknown => {
    let v: unknown = "x";
    for (let i = 0; i < levels; i++) v = [v];
    return v;
  };

  assert.equal(sprint(nested(20)), "[".repeat(20) + "x" + "]".repeat(20));
  assert.equal(sprint(nested(21)), "[".repeat(20) + "...");
  assert.equal(sprint(nested(100_000)), "[".repeat(20) + "...");
});

test("a mapping of many keys prints its first 200 bytes and ...", () => {
  const m = new Map<string, string>();
  for (let i = 0; i < 1000; i++) m.set(`key${String(i).padStart(4, "0")}`, "v");

  const got = sprint(m);

  assert.ok(got.startsWith("map[key0000:v key0001:v key0002:v"), got);
  assert.ok(got.endsWith("..."), got);
  assert.equal(Buffer.byteLength(got), 203);
});

test("a cut never splits a character", () => {
  const got = sprint(["é".repeat(300)]);

  assert.equal(got, "[" + "é".repeat(99) + "...");
});

test("a scalar string prints in full whatever its length", () => {
  assert.equal(sprint("z".repeat(5000)), "z".repeat(5000));
});
