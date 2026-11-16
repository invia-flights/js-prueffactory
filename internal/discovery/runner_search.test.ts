// Where a runner is looked for in the scripts of a package (spec 17, G9).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { findOtherRunners, otherRunnersUnsupported } from "./runner_search.ts";

function runnersIn(scripts: Record<string, string>): string[] {
  return findOtherRunners(new Map(Object.entries(scripts)), [], false).map(
    (f) => `${f.name} @ ${f.place}`,
  );
}

describe("the runner word of a script", () => {
  const cases: [string, string, string | null][] = [
    ["plain", "jest", "Jest"],
    ["with an assignment", "CI=1 vitest run", "Vitest"],
    ["behind cross-env", "cross-env NODE_ENV=test jest", "Jest"],
    ["behind c8", "c8 --reporter lcov mocha", "Mocha"],
    ["behind npx", "npx --no-install jest", "Jest"],
    ["behind npm exec", "npm exec -- ava", "AVA"],
    ["by its path", "./node_modules/.bin/mocha", "Mocha"],
    [
      "node and Mocha's start file",
      "node node_modules/mocha/bin/mocha.js test/",
      "Mocha",
    ],
    ["node --test", "node --test", "node --test"],
    [
      "node with an option and --test",
      "node --import ./a.js --test",
      "node --test",
    ],
    ["node --test=value", "node --test=x", "node --test"],
    ["node running a file", "node scripts/run.js --test", null],
    ["node with an option and no --test", "node --require ./a.js run.js", null],
    ["a wrapper around nothing", "c8 echo hi", null],
    ["a word that is not a runner", "echo jest", null],
    ["a script that needs a shell", "jest | tee out", null],
  ];
  for (const [name, script, want] of cases) {
    test(name, () => {
      const got = runnersIn({ "test:x": script });
      assert.deepEqual(
        got,
        want === null ? [] : [`${want} @ the script test:x`],
      );
    });
  }
});

test("the test script itself is not searched, every other script is, in name order", () => {
  assert.deepEqual(runnersIn({ test: "jest", b: "vitest", a: "jest" }), [
    "Jest @ the script a",
    "Vitest @ the script b",
  ]);
});

test("a package with many places names twenty and counts the rest", () => {
  const scripts: Record<string, string> = {};
  for (let i = 0; i < 25; i++)
    scripts[`s${String(i).padStart(2, "0")}`] = "jest";
  const u = otherRunnersUnsupported(
    findOtherRunners(new Map(Object.entries(scripts)), [], false),
  );
  assert.ok(u.reason.includes("s19"), u.reason);
  assert.ok(!u.reason.includes("s20"), u.reason);
  assert.ok(u.reason.includes("and 5 more places"), u.reason);
});

test("the same runner in the same place is named once", () => {
  const u = otherRunnersUnsupported(
    findOtherRunners(new Map([["a", "jest && jest --ci"]]), [], false),
  );
  assert.equal(u.reason.split("Jest, in the script a").length, 2, u.reason);
});
