// Every distinct error text that gopkg.in/yaml.v3 v3.0.1 gave on a corpus of
// mutated and generated YAML, compared with the port: the text yaml.Unmarshal
// returns, the text a yaml.Decoder returns, and the line the text names.
//
// The cases are testdata/go-oracle-errors.json. A text counts as distinct when
// its line numbers and the payload in quotes and backticks are blanked and
// repeated lines of a multi-line text are folded; the input kept for it is the
// shortest the corpus had. The standalone program that records the file sits
// next to it (go-oracle-errors.go.txt) and needs only the pinned yaml.v3.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { Decoder, unmarshal, YAMLError, YAMLTypeError } from "./yaml.ts";

interface ErrorCase {
  name: string;
  text?: string;
  base64?: string;
  unmarshalError: string;
  documentsError: string;
  line: number;
}

const oracle = JSON.parse(
  readFileSync(
    new URL("./testdata/go-oracle-errors.json", import.meta.url),
    "utf8",
  ),
) as { cases: ErrorCase[] };

function inputOf(c: ErrorCase): Uint8Array {
  if (c.base64 !== undefined) return Buffer.from(c.base64, "base64");
  return Buffer.from(c.text ?? "", "utf8");
}

function unmarshalError(data: Uint8Array): string {
  try {
    unmarshal(data, { kind: "any" });
  } catch (e) {
    if (e instanceof YAMLError || e instanceof YAMLTypeError) return e.message;
    throw e;
  }
  return "";
}

function documentsError(data: Uint8Array): string {
  try {
    const dec = new Decoder(data);
    while (dec.decode() !== null) {
      // Each document is read; only the first failure matters.
    }
  } catch (e) {
    if (e instanceof YAMLError) return e.message;
    throw e;
  }
  return "";
}

function lineOf(...texts: string[]): number {
  for (const t of texts) {
    const m = /line (\d+)/.exec(t);
    if (m?.[1] !== undefined) return Number(m[1]);
  }
  return 0;
}

describe("the oracle of error texts", () => {
  test("holds a case for every kind of error text the corpus produced", () => {
    assert.ok(oracle.cases.length >= 200);
    assert.equal(
      new Set(oracle.cases.map((c) => c.name)).size,
      oracle.cases.length,
    );
    for (const c of oracle.cases) {
      assert.ok(
        c.unmarshalError !== "" || c.documentsError !== "",
        `${c.name} has no error`,
      );
    }
  });
});

describe("the port gives the error text of Go's yaml.v3", () => {
  for (const c of oracle.cases) {
    const label = c.name.slice(0, 120).replaceAll("\n", " | ");
    test(`Unmarshal: ${label}`, () => {
      assert.equal(unmarshalError(inputOf(c)), c.unmarshalError);
    });
    test(`Decoder: ${label}`, () => {
      assert.equal(documentsError(inputOf(c)), c.documentsError);
    });
    test(`line: ${label}`, () => {
      const data = inputOf(c);
      assert.equal(lineOf(unmarshalError(data), documentsError(data)), c.line);
    });
  }
});
