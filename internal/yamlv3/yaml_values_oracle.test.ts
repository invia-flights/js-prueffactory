// Four places where the port differed from gopkg.in/yaml.v3 v3.0.1 (spec 19,
// ticket 30, finding N5): a timestamp with two spaces between date and time,
// map keys that are equal as numbers, a scalar tagged !!map or !!seq in a type
// error, and (in internal/gocompat/unmarshal_order.test.ts) the first error in
// document order.
//
// The cases are testdata/go-oracle-values.json, a batch of its own: the
// standalone program that records it (go-oracle-values.go.txt) needs only the
// pinned yaml.v3. A case of target "any" holds the decoded value and the nodes
// of every document; a case of target "typed" holds the error text of
// yaml.Unmarshal into a struct of a map, a slice, a bool, a string and a
// pointer to a struct.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import type { Schema } from "./decode.ts";
import {
  judgeDocuments,
  recordedDocuments,
  judgeUnmarshal,
  type Result,
} from "./oracle_dump.testutil.ts";
import { unmarshal, YAMLError, YAMLTypeError } from "./yaml.ts";

interface ValuesCase {
  name: string;
  text: string;
  target: "any" | "typed";
  unmarshal: Result;
  documents?: Result;
}

const oracle = JSON.parse(
  readFileSync(
    new URL("./testdata/go-oracle-values.json", import.meta.url),
    "utf8",
  ),
) as { recordedFrom: string; cases: ValuesCase[] };

// The Go type `typed` of the generator.
const stringSchema: Schema = { kind: "string" };
const typed: Schema = {
  kind: "struct",
  type: "main.typed",
  fields: [
    {
      name: "m",
      schema: {
        kind: "map",
        type: "map[string]string",
        key: stringSchema,
        elem: stringSchema,
      },
    },
    {
      name: "l",
      schema: { kind: "slice", type: "[]string", elem: stringSchema },
    },
    { name: "b", schema: { kind: "bool" } },
    { name: "s", schema: stringSchema },
    {
      name: "p",
      schema: {
        kind: "pointer",
        type: "*main.inner",
        elem: {
          kind: "struct",
          type: "main.inner",
          fields: [{ name: "a", schema: stringSchema }],
        },
      },
    },
  ],
};

function typedError(text: string): Result {
  try {
    unmarshal(Buffer.from(text, "utf8"), typed);
  } catch (e) {
    if (e instanceof YAMLError || e instanceof YAMLTypeError) {
      return { error: e.message };
    }
    throw e;
  }
  return {};
}

describe("the oracle of decoded values", () => {
  test("holds at least three cases for each of the three YAML places", () => {
    assert.match(oracle.recordedFrom, /^gopkg\.in\/yaml\.v3 v3\.0\.1 with Go /);
    for (const prefix of ["timestamp: ", "keys: ", "tagged scalar: "]) {
      const n = oracle.cases.filter((c) => c.name.startsWith(prefix)).length;
      assert.ok(n >= 3, `${prefix} has ${String(n)} cases`);
    }
    assert.equal(
      new Set(oracle.cases.map((c) => c.name)).size,
      oracle.cases.length,
    );
  });
});

describe("the port gives the values, nodes and error texts of Go's yaml.v3", () => {
  for (const c of oracle.cases) {
    const data = Buffer.from(c.text, "utf8");
    if (c.target === "any") {
      test(`Unmarshal: ${c.name}`, () => {
        assert.deepEqual(judgeUnmarshal(data), c.unmarshal);
      });
      test(`Decoder: ${c.name}`, () => {
        assert.deepEqual(judgeDocuments(data), recordedDocuments(c.documents));
      });
    } else {
      test(`Unmarshal into a struct: ${c.name}`, () => {
        assert.deepEqual(typedError(c.text), c.unmarshal);
      });
    }
  }
});
