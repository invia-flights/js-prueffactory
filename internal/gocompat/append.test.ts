import assert from "node:assert/strict";
import { test } from "node:test";

import { appendAll } from "./append.ts";

test("appendAll adds the elements in order and leaves the source alone", () => {
  const target = [1, 2];
  const items = [3, 4, 5];

  appendAll(target, items);

  assert.deepEqual(target, [1, 2, 3, 4, 5]);
  assert.deepEqual(items, [3, 4, 5]);
});

test("appendAll adds the elements of any iterable", () => {
  const target = ["a"];

  appendAll(target, new Set(["b", "c"]));

  assert.deepEqual(target, ["a", "b", "c"]);
});

test("appendAll takes a million elements, where a spread overflows the stack", () => {
  const items = Array.from({ length: 1_000_000 }, (_, i) => i);
  const target: number[] = [];

  appendAll(target, items);

  assert.equal(target.length, 1_000_000);
  assert.equal(target[999_999], 999_999);
});
