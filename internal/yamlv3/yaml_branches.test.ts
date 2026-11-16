// Branches of the yaml.v3 port that neither the corpus nor the inline cases of
// yaml.test.ts reach: the percent-escapes of a tag (scanner), the reader's two
// refusals of a malformed UTF-8 sequence, and a struct field set twice through
// an alias (decoder).
//
// Every expectation below was recorded by running gopkg.in/yaml.v3 v3.0.1
// (yaml.Unmarshal into interface{}, and into a struct with one field `a`).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { type Schema, unmarshal, YAMLError, YAMLTypeError } from "./yaml.ts";

const anything: Schema = { kind: "any" };

function failure(data: Uint8Array, schema: Schema = anything): string {
  try {
    unmarshal(data, schema);
  } catch (e) {
    if (e instanceof YAMLError || e instanceof YAMLTypeError) return e.message;
    throw e;
  }
  return "";
}

function bytes(...parts: (string | number[])[]): Uint8Array {
  return Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p))),
  );
}

describe("percent-escapes in a tag are read as UTF-8 octets", () => {
  const accepted: [string, string][] = [
    ["a one-byte escape", "a: !<tag:%41> x\n"],
    ["a two-byte escape", "a: !<tag:%C3%A9> x\n"],
    ["a three-byte escape", "a: !<tag:%E2%82%AC> x\n"],
    ["a four-byte escape", "a: !<tag:%F0%9F%98%80> x\n"],
    ["a shorthand tag", "a: !%C3%A9x y\n"],
  ];
  for (const [name, text] of accepted) {
    test(`${name} is accepted`, () => {
      const v = unmarshal(Buffer.from(text), anything);
      assert.ok(v instanceof Map);
      assert.equal(v.get("a"), text.endsWith("y\n") ? "y" : "x");
    });
  }

  test("a tag directive with a valid escape is accepted", () => {
    assert.equal(
      unmarshal(Buffer.from("%TAG !e! tag:%C3%A9:\n--- !e!x 1\n"), anything),
      "1",
    );
  });

  const refused: [string, string, string][] = [
    ["a leading octet that is a continuation", "a: !<tag:%80> x\n", "found an incorrect leading UTF-8 octet"],
    ["a leading octet that is never valid", "a: !<tag:%FF> x\n", "found an incorrect leading UTF-8 octet"],
    ["a shorthand tag with such a leading octet", "a: !%FF y\n", "found an incorrect leading UTF-8 octet"],
    ["a trailing octet that is no continuation", "a: !<tag:%C3%41> x\n", "found an incorrect trailing UTF-8 octet"],
    ["a trailing octet in a tag directive", "%TAG !e! tag:%C3%41:\n--- !e!x 1\n", "found an incorrect trailing UTF-8 octet"],
    ["a percent sign without two hex digits", "a: !<tag:%zz> x\n", "did not find URI escaped octet"],
    ["a sequence that stops at the end of the input", "a: !<tag:%C3", "did not find URI escaped octet"],
    ["a sequence that stops at a lone percent sign", "a: !<tag:%C3%", "did not find URI escaped octet"],
  ]; // prettier-ignore
  for (const [name, text, message] of refused) {
    test(`${name} is refused`, () => {
      assert.equal(failure(Buffer.from(text)), `yaml: ${message}`);
    });
  }
});

describe("the reader refuses a malformed UTF-8 sequence", () => {
  const cases: [string, number[], string][] = [
    ["an overlong two-byte sequence", [0xc0, 0x80], "invalid length of a UTF-8 sequence"],
    ["an overlong three-byte sequence", [0xe0, 0x80, 0x80], "invalid length of a UTF-8 sequence"],
    ["a surrogate", [0xed, 0xa0, 0x80], "invalid Unicode character"],
    ["a code point above U+10FFFF", [0xf4, 0x90, 0x80, 0x80], "invalid Unicode character"],
    ["a five-byte lead octet", [0xf8, 0x88, 0x80, 0x80, 0x80], "invalid leading UTF-8 octet"],
  ]; // prettier-ignore
  for (const [name, octets, message] of cases) {
    test(`${name} is refused`, () => {
      assert.equal(failure(bytes("a: ", octets, "\n")), `yaml: ${message}`);
    });
  }
});

test("a struct field set twice, once through an alias, is an error of the decode", () => {
  const schema: Schema = {
    kind: "struct",
    type: "main.T",
    fields: [{ name: "a", schema: anything }],
  };
  // The keys differ in kind (scalar and alias), so the mapping's own check
  // for a repeated key does not see them; the field check does.
  assert.equal(
    failure(Buffer.from("&k a: 1\n*k : 2\n"), schema),
    "yaml: unmarshal errors:\n  line 2: field a already set in type main.T",
  );
  // The same key written twice is caught earlier, by the mapping.
  assert.equal(
    failure(Buffer.from("a: 1\na: 2\n"), schema),
    'yaml: unmarshal errors:\n  line 2: mapping key "a" already defined at line 1',
  );
});

// A mapping that is the key of another mapping is refused with its own text,
// the keys of its map in the order of compareKeys. Keys of different kinds
// used to compare equal and fell back to their text, which is not transitive
// (2 < 10 by value, 10 < 11.5 and 11.5 < 2 by text): the sort then
// gave a text that depended on the order of insertion.
describe("the keys of a map in an error text are in one order whatever the order they were written in", () => {
  const keys: [string, string][] = [
    ["null", `interface {}(nil):"a"`],
    ["true", `true:"b"`],
    ["2", `2:"c"`],
    ["10", `10:"d"`],
    ["11.5", `11.5:"e"`],
    ['"x"', `"x":"f"`],
  ];

  function refusedKey(order: readonly number[]): string {
    const entries = order.map(
      (i) => `${keys[i]?.[0] ?? ""}: ${"abcdef"[i] ?? ""}`,
    );
    return failure(Buffer.from(`? [{${entries.join(", ")}}]\n: x\n`));
  }

  function permutations(xs: number[]): number[][] {
    if (xs.length === 0) return [[]];
    return xs.flatMap((x, i) =>
      permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((tail) => [
        x,
        ...tail,
      ]),
    );
  }

  test("nil, bool, int, float, string: the kinds in this order, the values within a kind", () => {
    assert.equal(
      refusedKey([0, 1, 2, 3, 4, 5]),
      `yaml: invalid map key: []interface {}{map[interface {}]interface {}{${keys.map((k) => k[1]).join(", ")}}}`,
    );
  });

  test("every order of insertion of six keys of five kinds gives that text", () => {
    const want = refusedKey([0, 1, 2, 3, 4, 5]);
    const orders = permutations(keys.map((_, i) => i));
    assert.equal(orders.length, 720);
    for (const order of orders) {
      assert.equal(refusedKey(order), want, order.join(","));
    }
  });
});
