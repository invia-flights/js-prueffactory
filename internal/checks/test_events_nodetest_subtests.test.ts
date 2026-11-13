// Helper seam (spec 17, ticket 11, finding T8): the node:test reporter, run for
// real, says which tests are subtests of a test, which tests failed only
// because a subtest failed, and the reader counts the tests that share a name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { realNodeEvents } from "./node_test_events.testutil.ts";
import { parseTestEvents } from "./test_events.ts";

const source = `
const { test, describe, it } = require("node:test");

describe("math", () => {
  it("top", async (t) => {
    await t.test("mid", async (t) => {
      await t.test("deep", () => {
        throw new Error("deep is broken");
      });
    });
  });
});
test("plain", () => {});
test("twin", () => {});
test("twin", async (t) => {
  await t.test("child", () => {});
});
test("own", async (t) => {
  await t.test("child", () => {});
  throw new Error("own is broken");
});
`;

test("the reporter names the outermost test around a subtest, and a describe block is not one", (t) => {
  const { events } = realNodeEvents(t, { "test/a.test.js": source });

  const ev = parseTestEvents(Buffer.from(events));

  const byTitle = new Map(ev.tests.map((x) => [x.fullTitle, x]));
  const outer = (title: string): string | undefined =>
    byTitle.get(title)?.outerTest;
  assert.equal(outer("math top"), "", "its parent is a describe block");
  assert.equal(outer("math top mid"), "math top");
  assert.equal(outer("math top mid deep"), "math top");
  assert.equal(outer("plain"), "");
  assert.equal(outer("twin child"), "twin");
});

test("a test that failed only because a subtest failed says so, and one that failed on its own does not", (t) => {
  const { events } = realNodeEvents(t, { "test/a.test.js": source });

  const ev = parseTestEvents(Buffer.from(events));

  const byTitle = new Map(ev.tests.map((x) => [x.fullTitle, x]));
  const state = (title: string): unknown[] => [
    byTitle.get(title)?.outcome,
    byTitle.get(title)?.subtestsFailed,
  ];
  assert.deepEqual(state("math top mid deep"), ["failed", false]);
  assert.deepEqual(state("math top mid"), ["failed", true]);
  assert.deepEqual(state("math top"), ["failed", true]);
  assert.deepEqual(state("own"), ["failed", false]);
  assert.deepEqual(state("plain"), ["passed", false]);
});

test("the reader counts the tests of a file that share a full title, and those that share the title of the test around", (t) => {
  const { events } = realNodeEvents(t, { "test/a.test.js": source });

  const ev = parseTestEvents(Buffer.from(events));

  const counts = ev.tests.map((x) => [
    x.fullTitle,
    x.homonyms,
    x.outerHomonyms,
  ]);
  assert.deepEqual(
    counts.filter(([title]) => /^(plain|twin|own)/.test(String(title))),
    [
      ["plain", 1, 1],
      ["twin", 2, 1],
      ["twin", 2, 1],
      ["twin child", 1, 2],
      ["own", 1, 1],
      ["own child", 1, 1],
    ],
  );
});
