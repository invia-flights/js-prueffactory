import assert from "node:assert/strict";
import { test } from "node:test";

import { reasonCodes } from "./reason_codes.ts";

test("the reason codes are lower-case snake_case words, once each, in order", () => {
  for (const code of reasonCodes) {
    assert.match(code, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, code);
  }
  assert.equal(new Set(reasonCodes).size, reasonCodes.length, "a duplicate");
  assert.deepEqual([...reasonCodes], [...reasonCodes].sort());
});

test("the codes of the compose Limitations are in the list", () => {
  for (const code of [
    "compose_file_unreadable",
    "compose_files_not_used",
    "compose_keys_not_followed",
  ]) {
    assert.ok((reasonCodes as readonly string[]).includes(code), code);
  }
});
