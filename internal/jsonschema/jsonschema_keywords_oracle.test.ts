// The draft-07 validator against what the Go library said for the keywords the
// older oracle (jsonschema.test.ts) does not reach: non-finite numbers,
// propertyNames, contains with minContains and maxContains, multipleOf with a
// fraction, minProperties and maxProperties. Each has a valid and an invalid
// instance. The cases are testdata/go-oracle-keywords.json; the standalone Go
// program that records them sits next to it (go-oracle-keywords.go.txt).
//
// An instance spells the numbers JSON cannot hold as {"$f": "NaN"} (also
// "+Inf", "-Inf") for a float64 and {"$i": "5"} for an int.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  compile,
  toValue,
  type ValidationError,
  type Value,
} from "./jsonschema.ts";

interface Leaf {
  instance: string;
  keyword: string;
  message: string;
}

interface SchemaCase {
  schema: unknown;
  instance: unknown;
  leaves: Leaf[];
}

const oracle = JSON.parse(
  readFileSync(
    new URL("./testdata/go-oracle-keywords.json", import.meta.url),
    "utf8",
  ),
) as { schemas: SchemaCase[] };

// Differences from Go that a spec owns. The test marks them todo with the spec
// named; the spec that fixes the difference removes the mark.
function todoReason(c: SchemaCase): string | undefined {
  const schema = c.schema as Record<string, unknown>;
  if (
    schema.uniqueItems === true &&
    JSON.stringify(c.instance).includes('"$f"')
  ) {
    // The port throws "Cannot convert Infinity to a BigInt" where Go answers.
    return "spec 15 (finding N3): uniqueItems with .inf or .nan";
  }
  return undefined;
}

function leaves(e: ValidationError, out: Leaf[] = []): Leaf[] {
  if (e.causes.length === 0) {
    out.push({
      instance: "/" + e.instanceLocation.join("/"),
      keyword: e.kind.keywordPath.join("/"),
      message: e.kind.message,
    });
    return out;
  }
  for (const c of e.causes) leaves(c, out);
  return out;
}

// instanceOf reads the markers of the oracle's instances.
function instanceOf(v: unknown): Value {
  if (Array.isArray(v)) return v.map(instanceOf);
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && typeof o.$f === "string") {
      if (o.$f === "NaN") return NaN;
      if (o.$f === "+Inf") return Infinity;
      if (o.$f === "-Inf") return -Infinity;
      return Number(o.$f);
    }
    if (keys.length === 1 && typeof o.$i === "string") return BigInt(o.$i);
    return new Map(Object.entries(o).map(([k, e]) => [k, instanceOf(e)]));
  }
  return toValue(v);
}

function validate(schema: unknown, instance: unknown): Leaf[] {
  const err = compile(schema).validate(instanceOf(instance));
  return err === null ? [] : leaves(err);
}

describe("keywords the older oracle lacks give the Go library's error leaves", () => {
  for (const c of oracle.schemas) {
    const name = `${JSON.stringify(c.schema)} with ${JSON.stringify(c.instance)}`;
    const reason = todoReason(c);
    test(name, reason === undefined ? {} : { todo: reason }, () => {
      assert.deepEqual(validate(c.schema, c.instance), c.leaves);
    });
  }
});

describe("the oracle holds each keyword with a valid and an invalid instance", () => {
  const keywords = [
    "propertyNames",
    "contains",
    "minContains",
    "maxContains",
    "multipleOf",
    "minProperties",
    "maxProperties",
  ];
  for (const keyword of keywords) {
    test(keyword, () => {
      const mine = oracle.schemas.filter((c) =>
        Object.hasOwn(c.schema as object, keyword),
      );
      assert.ok(
        mine.some((c) => c.leaves.length === 0),
        "a valid instance",
      );
      assert.ok(
        mine.some((c) => c.leaves.length > 0),
        "an invalid instance",
      );
    });
  }

  test("non-finite numbers", () => {
    const nonFinite = oracle.schemas.filter((c) =>
      JSON.stringify(c.instance).includes('"$f"'),
    );
    assert.ok(nonFinite.some((c) => c.leaves.length === 0));
    assert.ok(nonFinite.some((c) => c.leaves.length > 0));
  });
});
