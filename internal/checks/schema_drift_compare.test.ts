// How schema.drift compares a committed file with a generated one (spec 19,
// ticket 21, finding P15): JSON and YAML files as parsed values, every other
// file as text with CRLF and LF alike, a binary file byte for byte. The
// answers are what a user reads: whether the files differ, how they were
// compared and what the diff shows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { driftDiff } from "./schema_drift_results.ts";
import { driftMaxYAMLNodes } from "./schema_drift_yaml.ts";
import { Turns } from "./turns.ts";

const text = (s: string): Uint8Array => Buffer.from(s, "utf8");

const turns = new Turns(new AbortController().signal);

async function compare(rel: string, committed: string, generated: string) {
  const [diff, differs, compared] = await driftDiff(
    rel,
    text(committed),
    text(generated),
    turns,
  );
  return { diff, differs, compared };
}

test("a YAML file with another key order, comments, quotes and flow style is no drift", async () => {
  const got = await compare(
    "config.yaml",
    "name: shop\nlimits:\n  rows: 10\n  cols: 4\ntags: [a, b]\n",
    "# generated\ntags:\n  - 'a'\n  - \"b\"\nlimits: {cols: 4, rows: 10}\nname: shop\n",
  );
  assert.deepEqual(got, { diff: "", differs: false, compared: "values" });
});

test("a YAML file with a changed value is drift, and the diff shows both sides as JSON with sorted keys", async () => {
  const got = await compare(
    "config.yml",
    "name: shop\nlimits:\n  rows: 10\n",
    "limits:\n  rows: 11\nname: shop\n",
  );
  assert.equal(got.differs, true);
  assert.equal(got.compared, "values");
  assert.equal(
    got.diff,
    [
      "--- a/config.yml",
      "+++ b/config.yml",
      "@@ -1,6 +1,6 @@",
      " {",
      '   "limits": {',
      '-    "rows": 10',
      '+    "rows": 11',
      "   },",
      '   "name": "shop"',
      " }",
      "",
    ].join("\n"),
  );
});

test("a number and the same text in quotes differ, and so do a boolean and its text", async () => {
  assert.equal((await compare("a.yaml", "v: 1\n", 'v: "1"\n')).differs, true);
  assert.equal(
    (await compare("a.yaml", "v: true\n", "v: 'true'\n")).differs,
    true,
  );
  assert.equal((await compare("a.yaml", "v: 1\n", "v: 1.0\n")).differs, false);
  assert.equal((await compare("a.yaml", "v: ~\n", "v: null\n")).differs, false);
});

test("numbers, infinities, timestamps and explicit tags are compared by what they are", async () => {
  // The same big integer, the same infinity, the same date: no drift.
  assert.equal(
    (
      await compare(
        "n.yaml",
        "a: 18446744073709551615\nb: .inf\nc: 2001-12-14\nd: !!str 12\n",
        "d: !!str 12\nc: 2001-12-14\nb: .Inf\na: 18446744073709551615\n",
      )
    ).differs,
    false,
  );
  // A date that differs, an integer one above the 64 bit range, a text where
  // the other file has a number.
  assert.equal(
    (await compare("n.yaml", "c: 2001-12-14\n", "c: 2001-12-15\n")).differs,
    true,
  );
  assert.equal(
    (
      await compare(
        "n.yaml",
        "a: 18446744073709551615\n",
        "a: 18446744073709551614\n",
      )
    ).differs,
    true,
  );
  assert.equal(
    (await compare("n.yaml", "d: !!str 12\n", "d: 12\n")).differs,
    true,
  );
  // A value that does not fit its tag is still compared, as its text.
  const bad = await compare("n.yaml", "a: !!int abc\n", "a: !!int abd\n");
  assert.deepEqual([bad.differs, bad.compared], [true, "values"]);
});

test("the order of a list is part of its value", async () => {
  assert.equal(
    (await compare("a.yaml", "v: [a, b]\n", "v: [b, a]\n")).differs,
    true,
  );
});

test("an alias counts as the value it names", async () => {
  const got = await compare(
    "a.yaml",
    "base: &x [1, 2]\nother: *x\n",
    "base: [1, 2]\nother: [1, 2]\n",
  );
  assert.deepEqual(got, { diff: "", differs: false, compared: "values" });
  assert.equal(
    (
      await compare(
        "a.yaml",
        "base: &x [1, 2]\nother: *x\n",
        "base: [1, 2]\nother: [1, 3]\n",
      )
    ).differs,
    true,
  );
});

test("a tag that is not a core tag is part of the value", async () => {
  assert.equal(
    (
      await compare(
        "ci.yml",
        "script: !reference [a, b]\n",
        "script: !other [a, b]\n",
      )
    ).differs,
    true,
  );
  assert.equal(
    (
      await compare(
        "ci.yml",
        "script: !reference [a, b]\n",
        "script: !reference [a, b]\n",
      )
    ).differs,
    false,
  );
});

test("several documents are compared in order", async () => {
  assert.equal(
    (await compare("a.yaml", "a: 1\n---\nb: 2\n", "---\na: 1\n---\n{b: 2}\n"))
      .differs,
    false,
  );
  assert.equal(
    (await compare("a.yaml", "a: 1\n---\nb: 2\n", "b: 2\n---\na: 1\n")).differs,
    true,
  );
});

test("a YAML file that does not parse on one side is compared as text", async () => {
  const got = await compare("a.yaml", "a: 1\n", "a: [1\n");
  assert.equal(got.differs, true);
  assert.equal(got.compared, "text");
});

test("a mapping key that is not a scalar makes the files compare as text", async () => {
  const got = await compare("a.yaml", "? [a, b]\n: 1\n", "? [a, b]\n: 1\n");
  assert.deepEqual(got, { diff: "", differs: false, compared: "text" });
  assert.equal(
    (await compare("a.yaml", "? [a, b]\n: 1\n", "? [b, a]\n: 1\n")).differs,
    true,
  );
});

test("a YAML file that expands past the node cap is compared as text, and quickly", async () => {
  // Nine levels of nine aliases each: 9^9 nodes when the aliases are expanded.
  const levels = ["a0: &a0 [x, x, x, x, x, x, x, x, x]"];
  for (let i = 1; i < 9; i++) {
    const prev = `*a${String(i - 1)}`;
    levels.push(
      `a${String(i)}: &a${String(i)} [${Array(9).fill(prev).join(", ")}]`,
    );
  }
  const bomb = levels.join("\n") + "\n";
  assert.ok(9 ** 9 > driftMaxYAMLNodes);

  const started = Date.now();
  const same = await compare("bomb.yaml", bomb, bomb);
  const other = await compare("bomb.yaml", bomb, bomb + "extra: 1\n");

  assert.deepEqual(same, { diff: "", differs: false, compared: "text" });
  assert.equal(other.differs, true);
  assert.equal(other.compared, "text");
  assert.ok(Date.now() - started < 30_000, "the comparison took too long");
});

test("an alias that contains itself is compared as text and ends", async () => {
  for (const cyclic of ["a: &a [*a]\n", "&a {b: *a}\n"]) {
    const got = await compare("loop.yaml", cyclic, cyclic);
    assert.deepEqual(got, { diff: "", differs: false, compared: "text" });
  }
});

test("only a file named .json, .jsonc, .yaml or .yml is compared as parsed values: JSON text under another name is compared as text", async () => {
  for (const name of ["data.txt", "data.lock", "data", "data.json5"]) {
    const got = await compare(name, '{"b":1,"a":2}', '{"a":2,"b":1}');
    assert.equal(got.compared, "text", name);
    assert.equal(got.differs, true, name);
  }
  const same = await compare("data.json", '{"b":1,"a":2}', '{"a":2,"b":1}');
  assert.deepEqual(same, { diff: "", differs: false, compared: "values" });
});

test("a text file that differs only in its line endings is no drift", async () => {
  assert.deepEqual(
    await compare("notes.txt", "one\ntwo\nthree\n", "one\r\ntwo\r\nthree\r\n"),
    { diff: "", differs: false, compared: "text" },
  );
  assert.deepEqual(await compare("notes.txt", "one\r\ntwo\r\n", "one\ntwo\n"), {
    diff: "",
    differs: false,
    compared: "text",
  });
});

test("a text file with a changed line is drift, and the diff shows the lines without their carriage returns", async () => {
  const got = await compare("crlf.txt", "a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n");
  assert.equal(got.differs, true);
  assert.equal(got.compared, "text");
  assert.equal(
    got.diff,
    "--- a/crlf.txt\n+++ b/crlf.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n",
  );
});

test("a lone carriage return is text and still counts", async () => {
  assert.equal((await compare("old.txt", "a\rb\n", "a\nb\n")).differs, true);
});

test("a binary file is compared byte for byte", async () => {
  const [diff, differs, compared] = await driftDiff(
    "bin.dat",
    Buffer.from([0x61, 0x00, 0x0d, 0x0a]),
    Buffer.from([0x61, 0x00, 0x0a]),
    turns,
  );
  assert.deepEqual(
    [diff, differs, compared],
    ["Binary files a/bin.dat and b/bin.dat differ\n", true, "bytes"],
  );
  assert.deepEqual(
    await driftDiff("bin.dat", Buffer.from([0, 1]), Buffer.from([0, 1]), turns),
    ["", false, "bytes", null],
  );
});
