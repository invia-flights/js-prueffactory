// A YAML error that the parser puts on the first line of a file has line 1
// (spec 18, P3). go-yaml counts lines from zero and prints none for a zero, so
// the Go build answered line 0 and the Finding had no location. These are the
// cases the parse oracle (testdata/parse-oracle.json) recorded with line 0 and
// the commit of spec 18 dropped from it; the messages are the oracle's.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseStructured } from "./artifacts_structured.ts";

const firstLine: [name: string, rel: string, text: string, message: string][] =
  [
    [
      "a second mapping value",
      "a.yaml",
      "key: value: x\n",
      "mapping values are not allowed in this context",
    ],
    [
      "a second mapping value after text that looks like a line number",
      "a.yaml",
      "a: line 1: x\nb: [\n",
      "mapping values are not allowed in this context",
    ],
    [
      "nesting past the depth guard",
      "a.yaml",
      "[".repeat(20000),
      "exceeded max depth of 10000",
    ],
    [
      "%YAML 1.3",
      "a.yaml",
      "%YAML 1.3\n---\na: 1\n",
      "found incompatible YAML document",
    ],
    [
      "an unknown directive",
      "a.yaml",
      "%FOO bar\n---\na: 1\n",
      "found unknown directive name",
    ],
    [
      "an empty document marker",
      "a.yaml",
      "...\n",
      "did not find expected node content",
    ],
    [
      "a tab that starts a token",
      "a.yaml",
      "\ta: 1\n",
      "found character that cannot start any token",
    ],
    [
      "an undefined tag handle",
      "a.yaml",
      "a: !foo!bar x\n",
      "found undefined tag handle",
    ],
    [
      "a backtick",
      "a.yaml",
      "a: `x`\n",
      "found character that cannot start any token",
    ],
    [
      "a short hex escape",
      "a.yml",
      'a: "\\x"\n',
      "did not find expected hexdecimal number",
    ],
    [
      "a short unicode escape",
      "a.yml",
      'a: "\\u12"\n',
      "did not find expected hexdecimal number",
    ],
  ];

for (const [name, rel, text, message] of firstLine) {
  test(`${name}: the error is on line 1`, () => {
    assert.deepEqual(parseStructured(rel, Buffer.from(text)), {
      rule: "invalid-yaml",
      line: 1,
      column: 0,
      message,
    });
  });
}

test("an error the parser cannot place keeps line 0", () => {
  // An alias to an anchor that is not there and a byte that is not UTF-8 name
  // no position in the parser's marks.
  assert.equal(
    parseStructured("a.yaml", Buffer.from("x: 1\ny: *nope\n"))?.line,
    0,
  );
  assert.equal(
    parseStructured("a.yaml", Buffer.from("a: \xff\xfe\n", "latin1"))?.line,
    0,
  );
});
