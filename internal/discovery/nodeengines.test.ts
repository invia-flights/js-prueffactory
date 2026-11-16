import assert from "node:assert/strict";
import { test } from "node:test";

import { parseNodeRange } from "./nodeengines.ts";

// lowest is the version deps.engines judges a package against (spec 19,
// ticket 16): the lowest version the range of engines.node allows.

function lowestOf(range: string): string | null {
  const r = parseNodeRange(range);
  assert.ok(r, `${range} is a range`);
  return r.lowest();
}

test("the lowest version of a range is its lowest bound", () => {
  const cases: [string, string][] = [
    [">=22", "22.0.0"],
    [">=22.11.1", "22.11.1"],
    ["^22.11", "22.11.0"],
    ["^0.10.0", "0.10.0"],
    ["~22.4", "22.4.0"],
    ["22.x", "22.0.0"],
    ["22", "22.0.0"],
    ["v22.3.0", "22.3.0"],
    [">=22 <25", "22.0.0"],
    ["18.17.0 - 22", "18.17.0"],
    [">22.1", "22.2.0"],
    [">22.1.4", "22.1.5"],
  ];
  for (const [range, want] of cases) {
    assert.equal(lowestOf(range), want, range);
  }
});

test("the lowest version of a range with alternatives is the lowest of them", () => {
  assert.equal(lowestOf("^24 || ^22.11"), "22.11.0");
  assert.equal(lowestOf("^22.11 || ^24"), "22.11.0");
  assert.equal(lowestOf(">=18.17 <19 || >=20.3"), "18.17.0");
});

test("an alternative that allows nothing does not count", () => {
  assert.equal(lowestOf(">=25 <24 || ^22.4"), "22.4.0");
});

test("a range without a lower bound, or that allows nothing, has no lowest version", () => {
  for (const range of ["*", "<25", "<=24.1", "x", ">=0.0.0", ">=25 <24"]) {
    assert.equal(lowestOf(range), null, range);
  }
});

test("a text that is no range has no lowest version", () => {
  assert.equal(parseNodeRange("lts or newer"), null);
});
