// The draft-07 validator and the formats against what the Go build's
// library said (testdata/go-oracle.json, generator go-oracle.go.txt).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { compile, toValue, type ValidationError } from "./jsonschema.ts";

interface Leaf {
  instance: string;
  keyword: string;
  message: string;
}

const oracle = JSON.parse(
  readFileSync(new URL("./testdata/go-oracle.json", import.meta.url), "utf8"),
) as {
  formats: { format: string; value: string; error: string }[];
  schemas: { schema: unknown; instance: unknown; leaves: Leaf[] }[];
};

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

function validate(schema: unknown, instance: unknown): Leaf[] {
  const err = compile(schema).validate(toValue(instance));
  return err === null ? [] : leaves(err);
}

describe("formats judge and word as the Go library does", () => {
  for (const f of oracle.formats) {
    test(`${f.format} ${JSON.stringify(f.value).slice(0, 80)}`, () => {
      const got = validate({ format: f.format }, f.value);
      assert.equal(got[0]?.message ?? "", f.error);
    });
  }
});

describe("draft-07 schemas give the Go library's error leaves", () => {
  for (const c of oracle.schemas) {
    test(`${JSON.stringify(c.schema)} with ${JSON.stringify(c.instance)}`, () => {
      assert.deepEqual(validate(c.schema, c.instance), c.leaves);
    });
  }
});

test("only local references resolve: the schema never loads anything", () => {
  assert.throws(
    () => compile({ $ref: "https://example.test/other.json" }),
    /must not load/,
  );
});

describe("uniqueItems compares non-finite numbers as numbers", () => {
  const unique = { type: "array", uniqueItems: true };
  const duplicate = (i: number, j: number): Leaf[] => [
    {
      instance: "/",
      keyword: "uniqueItems",
      message: `items at ${String(i)} and ${String(j)} are equal`,
    },
  ];

  test("two equal infinities are duplicates", () => {
    assert.deepEqual(validate(unique, [Infinity, Infinity]), duplicate(0, 1));
    assert.deepEqual(
      validate(unique, [-Infinity, 1, -Infinity]),
      duplicate(0, 2),
    );
  });

  test("opposite infinities are not duplicates", () => {
    assert.deepEqual(validate(unique, [Infinity, -Infinity]), []);
  });

  test("NaN never equals NaN", () => {
    assert.deepEqual(validate(unique, [NaN, NaN, NaN]), []);
  });

  test("non-finite and finite numbers mix without a false duplicate", () => {
    assert.deepEqual(
      validate(unique, [Infinity, 1, NaN, -Infinity, Number.MAX_VALUE, 0]),
      [],
    );
    assert.deepEqual(validate(unique, [Infinity, 1, NaN, 1]), duplicate(1, 3));
    assert.deepEqual(
      validate(unique, [[Infinity], [Infinity]]),
      duplicate(0, 1),
    );
    assert.deepEqual(validate(unique, [[NaN], [NaN]]), []);
  });

  test("a non-finite number in a list of strings gets the schema error", () => {
    const stages = {
      type: "array",
      items: { type: "string" },
      uniqueItems: true,
    };
    assert.deepEqual(validate(stages, [Infinity, "build"]), [
      { instance: "/0", keyword: "", message: "invalid jsonType float64" },
    ]);
  });
});

describe("names are looked up among own properties only", () => {
  test("format: toString is an unknown format and asserts nothing", () => {
    assert.deepEqual(validate({ format: "toString" }, "anything"), []);
    assert.deepEqual(validate({ format: "constructor" }, "anything"), []);
    assert.deepEqual(validate({ format: "__proto__" }, "anything"), []);
  });

  test("a known format still asserts", () => {
    assert.equal(validate({ format: "uri" }, "relative/path").length, 1);
  });

  test("a pattern that is the name of an inherited member is a pattern", () => {
    const schema = { pattern: "constructor" };
    assert.deepEqual(validate(schema, "my constructor"), []);
    assert.equal(validate(schema, "other").length, 1);
    assert.equal(validate({ pattern: "toString" }, "x").length, 1);
  });
});

describe("a $ref cycle that never reaches content is a compile error", () => {
  test("a schema that refers to itself", () => {
    assert.throws(() => compile({ $ref: "#" }), /cycle|loop/i);
  });

  test("a cycle of two schemas", () => {
    assert.throws(
      () =>
        compile({
          definitions: {
            a: { $ref: "#/definitions/b" },
            b: { $ref: "#/definitions/a" },
          },
          $ref: "#/definitions/a",
        }),
      /cycle|loop/i,
    );
  });

  test("a cycle that is only reachable through a property still compiles", () => {
    const schema = {
      type: "object",
      properties: { next: { $ref: "#" } },
    };
    assert.doesNotThrow(() => compile(schema));
  });

  test("a recursive tree compiles and validates", () => {
    const tree = {
      definitions: {
        node: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string" },
            children: { type: "array", items: { $ref: "#/definitions/node" } },
          },
        },
      },
      $ref: "#/definitions/node",
    };
    assert.deepEqual(
      validate(tree, { name: "a", children: [{ name: "b", children: [] }] }),
      [],
    );
    assert.equal(
      validate(tree, { name: "a", children: [{ name: 1 }] }).length,
      1,
    );
  });
});
