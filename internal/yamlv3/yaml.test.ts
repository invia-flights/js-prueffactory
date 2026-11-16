// The yaml.v3 port judges every YAML file under testdata/ and the inline
// cases exactly as gopkg.in/yaml.v3 did: the same documents, nodes, lines and
// columns, decoded values and error texts. The expected results were recorded
// from Go (internal/gocompat/testdata/yaml-oracle.json, generator beside it).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { Decoder } from "./yaml.ts";
import {
  judgeDocuments,
  recordedDocuments,
  judgeUnmarshal,
  type Result,
} from "./oracle_dump.testutil.ts";

const repo = path.resolve(import.meta.dirname, "../..");

interface Case {
  name: string;
  text?: string;
  base64?: string;
  unmarshal: Result;
  documents: Result;
  compose: string;
}
interface Oracle {
  files: Case[];
  cases: Case[];
}

export const oracle = JSON.parse(
  readFileSync(
    path.join(repo, "internal/gocompat/testdata/yaml-oracle.json"),
    "utf8",
  ),
) as Oracle;

export function inputOf(c: Case, fromFile: boolean): Uint8Array {
  if (fromFile) return readFileSync(path.join(repo, c.name));
  if (c.base64 !== undefined) return Buffer.from(c.base64, "base64");
  return Buffer.from(c.text ?? "", "utf8");
}

test("a node carries neither comments nor the name of its anchor, and an alias still reaches its anchored node", () => {
  const text =
    "# head\nbase: &b # line\n  x: 1\n  # foot of the first value\nuse: *b\n# tail\n";
  const [doc] = new Decoder(Buffer.from(text)).decode()?.content ?? [];
  assert.ok(doc);
  const [baseKey, base, , alias] = doc.content;
  assert.ok(baseKey && base && alias);
  assert.deepEqual(Object.keys(base).sort(), [
    "alias",
    "column",
    "content",
    "kind",
    "line",
    "style",
    "tag",
    "value",
  ]);
  assert.equal(alias.alias, base);
  assert.equal(alias.value, "b");
});

for (const [fromFile, list] of [
  [true, oracle.files],
  [false, oracle.cases],
] as const) {
  for (const c of list) {
    test(`yaml.Unmarshal agrees with Go: ${c.name}`, () => {
      assert.deepEqual(judgeUnmarshal(inputOf(c, fromFile)), c.unmarshal);
    });
    test(`yaml.Decoder agrees with Go: ${c.name}`, () => {
      // The generator stops at the first error and records what came before.
      assert.deepEqual(
        judgeDocuments(inputOf(c, fromFile)),
        recordedDocuments(c.documents),
      );
    });
  }
}
