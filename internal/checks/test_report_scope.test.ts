// Seam B for the scope of the re-run command of a test Finding (spec 17,
// ticket 11, finding T8): the event lines go in, the command of each Finding
// and what it runs come out, and a failing subtest is the only Gate.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  endOfSuite,
  findingOf,
  mochaNative,
  nodeNative,
  nodeTestInput,
  results,
  suiteInput,
} from "./test_report.testutil.ts";

const file = "/work/test/add.test.js";

const found = (title: string, path: string[], outer = ""): string =>
  JSON.stringify({
    ev: "found",
    file,
    title,
    fullTitle: [...path, title].join(" "),
    suitePath: path,
    outerTest: outer,
  });

const result = (
  title: string,
  path: string[],
  outcome: string,
  options: { outer?: string; subtestsFailed?: boolean } = {},
): string =>
  JSON.stringify({
    ev: "result",
    file,
    title,
    fullTitle: [...path, title].join(" "),
    suitePath: path,
    outerTest: options.outer ?? "",
    outcome,
    duration: 1,
    err: outcome === "failed" ? { name: "Error", message: "boom" } : null,
    subtestsFailed: options.subtestsFailed ?? false,
  });

test("a subtest two levels down is re-run by the outermost test around it, and a describe block does not count as a test", (t) => {
  const input = nodeTestInput(t, { "test/add.test.js": "x" });
  const r = results(
    input,
    nodeNative,
    found("top", ["math"]),
    found("mid", ["math", "top"], "math top"),
    found("deep", ["math", "top", "mid"], "math top"),
    result("deep", ["math", "top", "mid"], "failed", { outer: "math top" }),
    result("mid", ["math", "top"], "failed", {
      outer: "math top",
      subtestsFailed: true,
    }),
    result("top", ["math"], "failed", { subtestsFailed: true }),
    endOfSuite,
  );

  assert.equal(r.findings.length, 1, "the deep subtest has the one Gate");
  const f = findingOf(r, "test-failed");
  assert.equal(f.reproduction.test?.full_title, "math top mid deep");
  assert.deepEqual(f.reproduction.test.native_command, [
    "node",
    "--test",
    "--test-name-pattern=^math top$",
    "test/add.test.js",
  ]);
  assert.equal(f.reproduction.test.native_command_scope, "parent_test");
});

test("a test that failed for its subtests, with none of them failed in the events, keeps its Finding", (t) => {
  const input = nodeTestInput(t, { "test/add.test.js": "x" });
  const r = results(
    input,
    nodeNative,
    found("top", []),
    found("sub", ["top"], "top"),
    result("sub", ["top"], "passed", { outer: "top" }),
    result("top", [], "failed", { subtestsFailed: true }),
    endOfSuite,
  );

  const f = findingOf(r, "test-failed");
  assert.equal(f.reproduction.test?.full_title, "top");
  assert.equal(f.reproduction.test.native_command_scope, "test");
});

test("the command of a failed hook runs the file and says so, for both runners", (t) => {
  for (const [input, native] of [
    [nodeTestInput(t, { "test/setup.js": "x" }), nodeNative],
    [suiteInput(t, { "test/setup.js": "x" }), mochaNative],
  ] as const) {
    const r = results(
      input,
      native,
      `{"ev":"hook_fail","title":"before all","hookType":"before all","scope":"{root}","scopePath":[],"file":"/work/test/setup.js","err":{"name":"Error","message":"down"}}`,
      endOfSuite,
    );

    const repro = findingOf(r, "hook-failed").reproduction.test;
    assert.equal(repro?.native_command_scope, "file");
    assert.equal(repro.native_command.at(-1), "test/setup.js");
    assert.ok(
      !repro.native_command.some(
        (a) => a.includes("grep") || a.includes("pattern"),
      ),
      repro.native_command.join(" "),
    );
  }
});

test("two Mocha tests with one name are re-run by their file", (t) => {
  const input = suiteInput(t, { "test/add.test.js": "x" });
  const r = results(
    input,
    mochaNative,
    `{"ev":"found","id":1,"file":"${file}","title":"adds","fullTitle":"adds","suitePath":[]}`,
    `{"ev":"found","id":2,"file":"${file}","title":"adds","fullTitle":"adds","suitePath":[]}`,
    `{"ev":"result","id":1,"outcome":"passed","duration":1}`,
    `{"ev":"result","id":2,"outcome":"failed","duration":1,"err":{"name":"Error","message":"boom"}}`,
    endOfSuite,
  );

  const repro = findingOf(r, "test-failed").reproduction.test;
  assert.deepEqual(repro?.native_command, ["npx", "mocha", "test/add.test.js"]);
  assert.equal(repro.native_command_scope, "file");
});
