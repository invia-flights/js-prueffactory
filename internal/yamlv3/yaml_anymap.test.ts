// AnyMap is a Go map[interface{}]interface{}: spec 19, finding N5. Keys that
// are equal as numbers are one key, and the key of a float zero keeps the
// sign of the key stored last, as Go's map does (its key is replaced on every
// store). The expectations of the decoded maps are in testdata/go-oracle-values.json
// (yaml_values_oracle.test.ts); the iteration of the map itself is shown here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { AnyMap, GoUint64, unmarshal } from "./yaml.ts";

function decode(text: string): AnyMap {
  const v = unmarshal(Buffer.from(text), { kind: "any" });
  assert.ok(v instanceof AnyMap);
  return v;
}

test("a key 0.0 and a key -0.0 are one key whose sign is the sign of the last", () => {
  const first = decode("{0.0: a, -0.0: b}");
  const last = decode("{-0.0: a, 0.0: b}");

  assert.deepEqual(
    [...first.keys()].map((k) => Object.is(k, -0)),
    [true],
  );
  assert.deepEqual(
    [...last.keys()].map((k) => Object.is(k, -0)),
    [false],
  );
  assert.equal(first.size, 1);
  assert.equal(first.get(0), "b");
});

test("every way to walk the map gives the key with its sign", () => {
  const m = decode("{-0.0: a}");

  const viaKeys = [...m.keys()];
  const viaEntries = [...m.entries()].map(([k]) => k);
  const viaIterator = [...m].map(([k]) => k);
  const viaForEach: unknown[] = [];
  m.forEach((value, key, map) => {
    assert.equal(value, "a");
    assert.equal(map, m);
    viaForEach.push(key);
  });

  for (const keys of [viaKeys, viaEntries, viaIterator, viaForEach]) {
    assert.equal(keys.length, 1);
    assert.ok(Object.is(keys[0], -0));
  }
  assert.deepEqual([...m.values()], ["a"]);
});

test("a map without a zero key walks its keys as they are", () => {
  const m = decode("{1.5: a, 2: b, c: d}");

  assert.deepEqual([...m.keys()], [1.5, 2n, "c"]);
  assert.equal(m.has(2n), true);
});

test("a thisArg of forEach is the this of the callback", () => {
  const m = decode("{1.5: a}");
  const seen: unknown[] = [];
  const self = { id: "self" };

  m.forEach(function (this: unknown) {
    seen.push(this);
  }, self);

  assert.deepEqual(seen, [self]);
});

test("two spellings of one uint64 key are one key, two different values are two", () => {
  const same = decode("{18446744073709551615: a, 0xFFFFFFFFFFFFFFFF: b}");
  const different = decode(
    "{18446744073709551615: a, 18446744073709551614: b}",
  );

  assert.equal(same.size, 1);
  assert.deepEqual([...same.values()], ["b"]);
  assert.ok([...same.keys()][0] instanceof GoUint64);
  assert.equal(different.size, 2);
});
