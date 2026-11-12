// The converters between YAML values and JSON are loops with a stack of their
// own: a value nested far deeper than the stack of the tool could take is no
// danger (spec 15, P1).
import assert from "node:assert/strict";
import { test } from "node:test";

import * as yaml from "../yamlv3/yaml.ts";
import { jsonValue, marshalValue } from "./document_json.ts";

const levels = 50_000;

/** nestedArrays builds [[...[leaf]...]] without recursion. */
function nestedArrays(n: number, leaf: unknown): unknown {
  let v = leaf;
  for (let i = 0; i < n; i++) v = [v];
  return v;
}

/** nestedMaps builds {a: {a: ... leaf}} as yaml.v3 decodes mappings with string keys. */
function nestedMaps(n: number, leaf: unknown): unknown {
  let v = leaf;
  for (let i = 0; i < n; i++) v = new Map([["a", v]]);
  return v;
}

test("a value nested 50,000 levels converts to JSON values and back to text", () => {
  for (const build of [nestedArrays, nestedMaps]) {
    const value = build(levels, 7);

    const converted = jsonValue(value, Infinity);
    const text = marshalValue(converted);

    assert.notEqual(converted, undefined);
    const open = build === nestedArrays ? "[" : '{"a":';
    const close = build === nestedArrays ? "]" : "}";
    assert.equal(text, open.repeat(levels) + "7" + close.repeat(levels));
  }
});

test("jsonValue stops at the depth limit and says so with undefined", () => {
  assert.notEqual(jsonValue(nestedArrays(1000, 1), 1000), undefined);
  assert.equal(jsonValue(nestedArrays(1001, 1), 1000), undefined);
  assert.notEqual(jsonValue(nestedMaps(1000, 1), 1000), undefined);
  assert.equal(jsonValue(nestedMaps(1001, 1), 1000), undefined);
  // An empty container is a level as well.
  assert.notEqual(jsonValue(nestedArrays(999, []), 1000), undefined);
  assert.equal(jsonValue(nestedArrays(1000, []), 1000), undefined);
});

test("a value that contains itself ends at the depth limit", () => {
  const loop: unknown[] = [];
  loop.push(loop);

  assert.equal(jsonValue(loop), undefined);
});

test("jsonValue formats the keys of a YAML mapping and the values JSON has no type for", () => {
  const keys = new yaml.AnyMap([
    [1, "one"],
    [true, [new yaml.AnyMap([[null, 2n]])]],
  ]);

  const text = marshalValue(jsonValue(keys));

  // Go formats a nil key as <nil>, and Marshal escapes the angle brackets.
  assert.equal(text, '{"1":"one","true":[{"\\u003cnil\\u003e":2}]}');
});

test("marshalValue sorts keys byte-wise, escapes <, > and &, and fails for NaN and the infinities", () => {
  const m = new Map<string, unknown>([
    ["b", "<&>"],
    ["a", [1.5, null, false]],
  ]);

  assert.equal(
    marshalValue(m),
    '{"a":[1.5,null,false],"b":"\\u003c\\u0026\\u003e"}',
  );
  assert.equal(marshalValue([1, Number.NaN]), undefined);
  assert.equal(marshalValue(new Map([["x", Infinity]])), undefined);
  assert.equal(marshalValue(undefined), undefined);
});
