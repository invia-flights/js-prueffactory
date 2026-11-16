import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeRune,
  fullRune,
  goString,
  trimSpaceBytes,
  withoutBOM,
} from "./utf8.ts";

// Expected values follow Go's unicode/utf8 and bytes documentation.

test("decodeRune reads an invalid or cut sequence as one error byte", () => {
  assert.deepEqual(decodeRune(Buffer.from("\u00e9")), [0xe9, 2]);
  assert.deepEqual(decodeRune(Buffer.from([0xf0, 0x9f, 0x98])), [0xfffd, 1]);
  assert.deepEqual(decodeRune(Buffer.from([0xed, 0xa0, 0x80])), [0xfffd, 1]);
  assert.deepEqual(decodeRune(Buffer.from([0xc0, 0xaf])), [0xfffd, 1]);
  assert.deepEqual(decodeRune(new Uint8Array()), [0xfffd, 0]);
});

test("fullRune counts an invalid sequence as full and a cut one as not", () => {
  assert.equal(fullRune(Buffer.from([0xf0, 0x9f, 0x98])), false);
  assert.equal(fullRune(Buffer.from([0xf0, 0x9f, 0x22])), true);
  assert.equal(fullRune(Buffer.from([0xff])), true);
});

test("goString replaces each invalid byte with U+FFFD", () => {
  assert.equal(
    goString(Buffer.from([0x61, 0xf0, 0x9f, 0x98, 0x62])),
    "a\ufffd\ufffd\ufffdb",
  );
  assert.equal(goString(Buffer.from([0xed, 0xa0, 0x80])), "\ufffd\ufffd\ufffd");
  assert.equal(
    goString(Buffer.from("\ufeffx")),
    "\ufeffx",
    "a leading U+FEFF stays",
  );
});

test("trimSpaceBytes trims Unicode white space and stops at invalid bytes", () => {
  assert.equal(
    Buffer.from(trimSpaceBytes(Buffer.from("\u2028 x \u3000\t"))).toString(),
    "x",
  );
  assert.deepEqual(
    [...trimSpaceBytes(Buffer.from([0x20, 0xff, 0x20]))],
    [0xff],
  );
});

// The cases of the former copies (json_kind, the manifest reader of Discovery,
// the advisory step and the lockfile reader): a mark at the start goes once,
// a mark inside or a cut one stays, and a file without a mark comes back as it
// is, the same array.
const markedCases: [name: string, input: number[], want: number[]][] = [
  ["empty", [], []],
  ["only the mark", [0xef, 0xbb, 0xbf], []],
  ["the mark before text", [0xef, 0xbb, 0xbf, 0x7b, 0x7d], [0x7b, 0x7d]],
  [
    "two marks, only the first goes",
    [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x61],
    [0xef, 0xbb, 0xbf, 0x61],
  ],
  ["a cut mark of two bytes", [0xef, 0xbb], [0xef, 0xbb]],
  ["a cut mark of one byte", [0xef], [0xef]],
  [
    "a mark that is not at the start",
    [0x20, 0xef, 0xbb, 0xbf],
    [0x20, 0xef, 0xbb, 0xbf],
  ],
  [
    "bytes that start like a mark",
    [0xef, 0xbb, 0xbe, 0x61],
    [0xef, 0xbb, 0xbe, 0x61],
  ],
  ["no mark", [0x7b, 0x7d], [0x7b, 0x7d]],
];
for (const [name, input, want] of markedCases) {
  test(`withoutBOM: ${name}`, () => {
    assert.deepEqual([...withoutBOM(Uint8Array.from(input))], want);
  });
}

test("withoutBOM gives back the same array when there is no mark", () => {
  const plain = Uint8Array.from([0x31]);
  assert.equal(withoutBOM(plain), plain);
});
