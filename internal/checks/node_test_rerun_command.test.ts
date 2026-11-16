// Helper seam of the re-run command of a failing node:test test (spec 17,
// ticket 11, finding T8): the events of a real `node --test` run go through
// the Report's builder of Findings, and the command it gives for the test is
// run, on the Node that runs these tests. An exit code of 0 has to mean that
// the test passes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { realNodeEvents } from "./node_test_events.testutil.ts";
import { ranOf } from "./node_test_patterns.testutil.ts";
import { parseTestEvents } from "./test_events.ts";
import { suiteResults } from "./test_report.ts";
import { nodeNative, nodeTestInput } from "./test_report.testutil.ts";

const nested = (subtest: string): string => `
const { test } = require("node:test");

test("top level", async (t) => {
  await t.test("sub test", () => {
    console.log("RAN sub test");
    ${subtest}
  });
  await t.test("fine", () => {
    console.log("RAN fine");
  });
});
`;

const broken = nested('throw new Error("sub test is broken");');
const fixed = nested("");

interface Ran {
  status: number | null;
  ran: string[];
}

/** rerun runs the command of a Finding in the folder of the project. */
function rerun(root: string, command: readonly string[]): Ran {
  const [program, ...args] = command;
  assert.equal(program, "node");
  const r = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  });
  return { status: r.status, ran: ranOf(r.stdout) };
}

function commandOfFailure(t: TestContext, source: string) {
  const { root, events } = realNodeEvents(t, { "test/nested.test.js": source });
  const input = nodeTestInput(t, { "test/nested.test.js": source });
  const r = suiteResults(
    input,
    parseTestEvents(Buffer.from(events)),
    nodeNative,
  );
  const finding = r.findings.find(
    (f) => f.reproduction.test?.full_title === "top level sub test",
  );
  assert.ok(finding, "a Finding of the subtest");
  return { root, finding };
}

test("the command for a failing subtest runs the subtest and fails while it fails", (t) => {
  const { root, finding } = commandOfFailure(t, broken);

  const r = rerun(root, finding.reproduction.test?.native_command ?? []);

  assert.notEqual(r.status, 0, "the command must fail while the test fails");
  assert.ok(r.ran.includes("sub test"), `it ran ${r.ran.join(", ")}`);
});

test("the same command exits 0 once the subtest passes", (t) => {
  const { root, finding } = commandOfFailure(t, broken);
  writeFileSync(join(root, "test/nested.test.js"), fixed);

  const r = rerun(root, finding.reproduction.test?.native_command ?? []);

  assert.equal(r.status, 0);
  assert.ok(r.ran.includes("sub test"), `it ran ${r.ran.join(", ")}`);
});
