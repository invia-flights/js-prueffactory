// The two guards of the YAML reader against hostile aliases: a document whose
// aliases expand without end (a "billion laughs" file) and a value that
// contains itself. The Go oracle holds neither case, so the texts are stated
// here (they are go-yaml's: decode.go, "document contains excessive aliasing"
// and "anchor '<name>' value contains itself").
import assert from "node:assert/strict";
import { test } from "node:test";

import { unmarshal, YAMLError } from "./yaml.ts";

function decodeError(text: string): { message: string; ms: number } {
  const start = Date.now();
  try {
    unmarshal(Buffer.from(text, "utf8"), { kind: "any" });
  } catch (e) {
    assert.ok(e instanceof YAMLError, `not a YAMLError: ${String(e)}`);
    return { message: e.message, ms: Date.now() - start };
  }
  assert.fail("the document was decoded");
}

// laughs makes a document whose last list stands for 9^levels items.
function laughs(levels: number): string {
  let doc = "a0: &a0 [x, x, x, x, x, x, x, x, x]\n";
  for (let i = 1; i <= levels; i++) {
    const refs = Array<string>(9)
      .fill(`*a${String(i - 1)}`)
      .join(", ");
    doc += `a${String(i)}: &a${String(i)} [${refs}]\n`;
  }
  return doc;
}

test("aliases that expand without end are an error, quickly", () => {
  const got = decodeError(laughs(6));
  assert.match(got.message, /document contains excessive aliasing/);
  assert.ok(got.ms < 2000, `took ${String(got.ms)} ms`);
});

test("a mapping that expands without end is an error, quickly", () => {
  let doc = "m0: &m0 {k: v}\n";
  for (let i = 1; i <= 10; i++) {
    const p = `*m${String(i - 1)}`;
    doc += `m${String(i)}: &m${String(i)} {a: ${p}, b: ${p}, c: ${p}}\n`;
  }
  const got = decodeError(doc);
  assert.match(got.message, /document contains excessive aliasing/);
  assert.ok(got.ms < 2000, `took ${String(got.ms)} ms`);
});

test("a value that contains itself is an error, quickly", () => {
  const got = decodeError("a: &a [*a]\n");
  assert.match(got.message, /anchor 'a' value contains itself/);
  assert.ok(got.ms < 2000, `took ${String(got.ms)} ms`);
});

test("a mapping that contains itself is an error", () => {
  const got = decodeError("a: &a {b: *a}\n");
  assert.match(got.message, /anchor 'a' value contains itself/);
});

test("a few aliases of one small value are fine", () => {
  const value = unmarshal(Buffer.from("a: &a [1, 2]\nb: *a\nc: *a\n"), {
    kind: "any",
  });
  assert.deepEqual(
    value,
    new Map([
      ["a", [1n, 2n]],
      ["b", [1n, 2n]],
      ["c", [1n, 2n]],
    ]),
  );
});
