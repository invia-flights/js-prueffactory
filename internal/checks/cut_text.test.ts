import assert from "node:assert/strict";
import { test } from "node:test";

import { newRedactor } from "../redact/redact.ts";
import { cutList } from "./cut_text.ts";
import { unknownList } from "./registry_fetch.ts";

test("cutList says how many entries were left out", () => {
  assert.deepEqual(cutList(["a", "b"], 3), ["a", "b"]);
  assert.deepEqual(cutList(["a", "b", "c", "d", "e"], 3), [
    "a",
    "b",
    "c",
    "and 2 more",
  ]);
});

test("an unknown package name cut in the middle of a character stays valid text", () => {
  // Go: TestAnUnknownPackageNameCutInTheMiddleOfACharacterStaysValidText.
  // The 100th byte is inside the 3-byte character.
  const name = "@scope/" + "a".repeat(92) + "€€€";
  const [, list] = unknownList(newRedactor(), [name]);
  assert.ok(!list.includes("�"), list);
  assert.ok(Buffer.from(list).toString("utf8") === list);
  assert.ok(list.includes("..."), list);
});
