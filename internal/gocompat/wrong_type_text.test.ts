// The sentence for a value of the wrong type. The osv-scanner report reader,
// the Check types.strictness and the report check tool each wrote it by hand;
// unmarshalText is the one place now.
import assert from "node:assert/strict";
import { test } from "node:test";

import { type Schema, unmarshal, unmarshalText } from "./unmarshal.ts";

const schema: Schema = {
  kind: "struct",
  type: "doc",
  fields: [
    { name: "a", schema: { kind: "int" } },
    {
      name: "ids",
      schema: { kind: "slice", type: "[]int", elem: { kind: "int" } },
    },
    {
      name: "inner",
      schema: {
        kind: "struct",
        type: "inner",
        fields: [{ name: "n", schema: { kind: "int", type: "int64" } }],
      },
    },
  ],
};

const cases: readonly {
  name: string;
  json: string;
  root: string;
  text: string;
}[] = [
  {
    name: "a field of the top-level struct",
    json: '{"a":"x"}',
    root: "osvReport",
    text: "json: cannot unmarshal string into Go struct field osvReport.a of type int",
  },
  {
    name: "a field of an anonymous struct, which has no name before the dot",
    json: '{"a":true}',
    root: "",
    text: "json: cannot unmarshal bool into Go struct field .a of type int",
  },
  {
    name: "a field of a nested struct",
    json: '{"inner":{"n":1.5}}',
    root: "Set",
    text: "json: cannot unmarshal number 1.5 into Go struct field Set.inner.n of type int64",
  },
  {
    name: "an element of a list, where Go 1.27 leaves out Go struct field",
    json: '{"ids":[1,"x"]}',
    root: "Set",
    text: "json: cannot unmarshal string into Set.ids.1 of type int",
  },
];

for (const c of cases) {
  test(`unmarshalText words ${c.name}`, () => {
    let got = "";
    try {
      unmarshal(Buffer.from(c.json), schema);
    } catch (err) {
      got = unmarshalText(err, c.root);
    }
    assert.equal(got, c.text);
  });
}

test("unmarshalText gives the message of every other error", () => {
  assert.equal(unmarshalText(new Error("boom"), "Set"), "boom");
  assert.equal(unmarshalText("plain text", "Set"), "plain text");
  try {
    unmarshal(Buffer.from('"x"'), schema);
    assert.fail("a string is not a struct");
  } catch (err) {
    assert.equal(
      unmarshalText(err, "Set"),
      "json: cannot unmarshal string into Go value of type doc",
    );
  }
});
