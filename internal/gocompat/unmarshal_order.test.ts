// Which error json.Unmarshal returns when a document holds both a type error
// and a time that time.Parse refuses (spec 19, ticket 30, finding N5): the
// first in document order, and the decoding goes on after it. The cases are
// testdata/go-oracle-json-order.json, recorded by a standalone program of the
// standard library (go-oracle-json-order.go.txt); only dev/reportcheck reads
// JSON through this path.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  GoSlice,
  type Schema,
  unmarshal,
  unmarshalPartial,
  UnmarshalTypeError,
} from "./unmarshal.ts";

interface OrderCase {
  name: string;
  text: string;
  error: string;
  a: number;
  b: boolean;
  items: number[];
}

const oracle = JSON.parse(
  readFileSync(
    new URL("./testdata/go-oracle-json-order.json", import.meta.url),
    "utf8",
  ),
) as { recordedFrom: string; cases: OrderCase[] };

// The Go type `doc` of the generator.
const item: Schema = {
  kind: "struct",
  type: "doc",
  fields: [
    { name: "a", schema: { kind: "int" } },
    { name: "t", schema: { kind: "time" } },
  ],
};
const doc: Schema = {
  kind: "struct",
  type: "doc",
  fields: [
    { name: "a", schema: { kind: "int" } },
    { name: "t", schema: { kind: "time" } },
    { name: "b", schema: { kind: "bool" } },
    { name: "p", schema: { kind: "pointer", elem: { kind: "time" } } },
    { name: "l", schema: { kind: "slice", type: "[]doc", elem: item } },
  ],
};

// text is the message of an error as the report check tool words it.
function text(e: unknown): string {
  if (e instanceof UnmarshalTypeError) {
    return `json: cannot unmarshal ${e.value} into Go struct field doc.${e.field} of type ${e.type}`;
  }
  assert.ok(e instanceof Error);
  return e.message;
}

describe("the oracle of the order of errors", () => {
  test("holds at least three cases of each kind", () => {
    assert.match(oracle.recordedFrom, /^encoding\/json of Go 1\.27\.1/);
    const timeFirst = oracle.cases.filter((c) => c.error.startsWith("parsing"));
    const typeFirst = oracle.cases.filter((c) => c.error.startsWith("json:"));
    assert.ok(timeFirst.length >= 3);
    assert.ok(typeFirst.length >= 3);
  });
});

describe("json.Unmarshal of the port names the first error in document order", () => {
  for (const c of oracle.cases) {
    const data = Buffer.from(c.text, "utf8");
    test(`error: ${c.name}`, () => {
      let got = "";
      try {
        unmarshal(data, doc);
      } catch (e) {
        got = text(e);
      }
      assert.equal(got, c.error);
    });
    test(`what is left in the value: ${c.name}`, () => {
      const [value, err] = unmarshalPartial(data, doc);
      assert.equal(err === undefined ? "" : text(err), c.error);
      const v = value as { a: bigint; b: boolean; l: GoSlice | null };
      assert.equal(Number(v.a), c.a);
      assert.equal(v.b, c.b);
      const items = (v.l?.items() ?? []) as { a: bigint }[];
      assert.deepEqual(
        items.map((x) => Number(x.a)),
        c.items,
      );
    });
  }
});
