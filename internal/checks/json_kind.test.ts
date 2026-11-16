// The one function that says what kind of JSON a file is (spec 25,
// finding P14): is it JSON, may it hold comments, does it start with a byte
// order mark. The cases are those of the four readers it replaced:
// artifacts.structured (what the file's name allows), the targets of api.lint
// and schema.compile (strict JSON after the mark), the reader of schema.drift
// (strict JSON, one mark removed) and the text kind of the target index.
import assert from "node:assert/strict";
import { test } from "node:test";

import { withoutBOM } from "../gocompat/utf8.ts";
import { jsonKind } from "./json_kind.ts";

const mark = [0xef, 0xbb, 0xbf];

function bytes(...parts: (string | number[])[]): Uint8Array {
  return Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p))),
  );
}

interface Case {
  name: string;
  rel: string;
  data: Uint8Array;
  /** kind: strict JSON, JSON once the comments are gone, or neither. */
  kind: "json" | "jsonc" | "none";
  /** allows: what a reader of a file of this name accepts. */
  allows: "strict" | "commentsOnly" | "commentsAndTrailingCommas";
  hadBOM: boolean;
  /** parses: the file is valid for what its name allows. */
  parses: boolean;
}

const cases: Case[] = [
  {
    name: "plain JSON",
    rel: "a.json",
    data: bytes('{"a": 1}'),
    kind: "json",
    allows: "strict",
    hadBOM: false,
    parses: true,
  },
  {
    name: "a byte order mark",
    rel: "a.json",
    data: bytes(mark, '{"a": 1}'),
    kind: "json",
    allows: "strict",
    hadBOM: true,
    parses: true,
  },
  {
    name: "two byte order marks: only the first is removed",
    rel: "a.json",
    data: bytes(mark, mark, "1"),
    kind: "none",
    allows: "strict",
    hadBOM: true,
    parses: false,
  },
  {
    name: "a line comment in a file of a strict name",
    rel: "a.json",
    data: bytes("// c\n", '{"a": 1}'),
    kind: "jsonc",
    allows: "strict",
    hadBOM: false,
    parses: false,
  },
  {
    name: "a block comment after a byte order mark",
    rel: "a.json",
    data: bytes(mark, "/* c */", '{"a": 1}'),
    kind: "jsonc",
    allows: "strict",
    hadBOM: true,
    parses: false,
  },
  {
    name: "a trailing comma",
    rel: "a.json",
    data: bytes('{"a": 1,}'),
    kind: "none",
    allows: "strict",
    hadBOM: false,
    parses: false,
  },
  {
    name: "a .jsonc name with comments and a trailing comma",
    rel: "a.jsonc",
    data: bytes("// c\n", '{"a": 1,}'),
    kind: "none",
    allows: "commentsAndTrailingCommas",
    hadBOM: false,
    parses: true,
  },
  {
    name: "a .jsonc name with a comment",
    rel: "dir/a.jsonc",
    data: bytes("// c\n", '{"a": 1}'),
    kind: "jsonc",
    allows: "commentsAndTrailingCommas",
    hadBOM: false,
    parses: true,
  },
  {
    name: "a .json file of a tool that allows comments but no trailing comma",
    rel: ".mocharc.json",
    data: bytes("// c\n", '{"a": 1}'),
    kind: "jsonc",
    allows: "commentsOnly",
    hadBOM: false,
    parses: true,
  },
  {
    name: "a trailing comma in a file of a tool that allows comments only",
    rel: ".mocharc.json",
    data: bytes("// c\n", '{"a": 1,}'),
    kind: "none",
    allows: "commentsOnly",
    hadBOM: false,
    parses: false,
  },
  {
    name: "a .json file of a tool that allows comments and trailing commas",
    rel: "tsconfig.json",
    data: bytes("// c\n", '{"a": 1,}'),
    kind: "none",
    allows: "commentsAndTrailingCommas",
    hadBOM: false,
    parses: true,
  },
  {
    name: "a file under .vscode",
    rel: ".vscode/launch.json",
    data: bytes(mark, "// c\n", '{"a": 1,}'),
    kind: "none",
    allows: "commentsAndTrailingCommas",
    hadBOM: true,
    parses: true,
  },
  {
    name: "a file of another name whose top level is compilerOptions",
    rel: "tsconfig/base.json",
    data: bytes('{"compilerOptions": {"strict": true,},}'),
    kind: "none",
    allows: "commentsAndTrailingCommas",
    hadBOM: false,
    parses: true,
  },
  {
    name: "a manifest with a comment",
    rel: "package.json",
    data: bytes("// c\n", '{"name": "x"}'),
    kind: "jsonc",
    allows: "strict",
    hadBOM: false,
    parses: false,
  },
  {
    name: "an empty file",
    rel: "a.json",
    data: bytes(""),
    kind: "none",
    allows: "strict",
    hadBOM: false,
    parses: false,
  },
  {
    name: "only a byte order mark",
    rel: "a.json",
    data: bytes(mark),
    kind: "none",
    allows: "strict",
    hadBOM: true,
    parses: false,
  },
  {
    name: "a name without an extension holds plain JSON",
    rel: "LICENSE",
    data: bytes("[1, 2]"),
    kind: "json",
    allows: "strict",
    hadBOM: false,
    parses: true,
  },
];

for (const c of cases) {
  test(`jsonKind: ${c.name}`, () => {
    const got = jsonKind(c.rel, c.data);
    assert.deepEqual(
      {
        kind: got.kind,
        allows: got.allows,
        hadBOM: got.hadBOM,
        parses: got.parses,
      },
      { kind: c.kind, allows: c.allows, hadBOM: c.hadBOM, parses: c.parses },
    );
  });
}

test("jsonKind: the body has the byte order mark removed once and only at the start", () => {
  assert.deepEqual([...jsonKind("a.json", bytes(mark, "1")).body], [0x31]);
  assert.deepEqual(
    [...jsonKind("a.json", bytes(mark, mark, "1")).body],
    [...mark, 0x31],
  );
  assert.deepEqual([...withoutBOM(bytes(mark, mark, "a"))], [...mark, 0x61]);
  const plain = bytes("1");
  assert.equal(jsonKind("a.json", plain).body, plain);
});
