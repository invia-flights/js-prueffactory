// Seam A with the stand-in docker (spec 17, ticket 11; finding T8): the
// command that re-runs a failing node:test test runs it or says what it runs,
// and a failing subtest is one Gate. The events are the ones the real
// reporter writes for real test files, run on the host's Node; the stand-in
// plays the container that holds them.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { realNodeTestEvents } from "../checks/node_test_events.testutil.ts";
import { projectWith } from "./listchecks.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import {
  findingsOf,
  full,
  inventoryOf,
  oneExecution,
  packageContext,
  testCasesOf,
  type Full,
} from "./suites.testutil.ts";

const existing = "tests.existing";

const lock = '{"lockfileVersion":3,"packages":{}}';

/** run plays a node:test Suite whose test files are files (path -> source). */
async function run(
  t: TestContext,
  files: Record<string, string>,
): Promise<StandInRun> {
  const events = realNodeTestEvents(t, files);
  const project = projectWith(t, {
    "package.json": JSON.stringify({
      name: "demo",
      scripts: { test: "node --test" },
    }),
    "package-lock.json": lock,
    ...files,
  });
  const r = await standInRun(
    t,
    ["test", project, "--only", `package.install,${existing}`],
    {
      containers: [
        { match: { cmd: "node-test-reporter" }, exit: 1 },
        {
          match: { name: "events-c-0002" },
          files: { "/jspf-out/events.jsonl": events },
        },
      ],
    },
  );
  assert.notEqual(r.reportDir, "", r.stderr);
  return r;
}

function failures(s: Full): ReturnType<typeof findingsOf> {
  return findingsOf(s, existing).filter((f) => f.rule_id === "test-failed");
}

const nested = `
const { test } = require("node:test");

test("top level", async (t) => {
  await t.test("sub test", () => {
    throw new Error("sub test is broken");
  });
  await t.test("fine", () => {});
});
`;

test("a failing subtest has the one Gate, and its re-run command runs the test around it and says so", async (t) => {
  const r = await run(t, { "test/nested.test.js": nested });

  const s = full(r);
  const fs = failures(s);
  assert.deepEqual(
    fs.map((f) => f.reproduction.test?.full_title),
    ["top level sub test"],
    "one Finding, the subtest's",
  );
  assert.equal(fs.filter((f) => f.gate).length, 1, "one Gate for one defect");
  const repro = fs[0]?.reproduction.test;
  assert.deepEqual(repro?.native_command, [
    "node",
    "--test",
    "--test-name-pattern=^top level$",
    "test/nested.test.js",
  ]);
  assert.equal(repro.native_command_scope, "parent_test");
});

test("the test around a failing subtest is failed and counted as before, and has no Finding", async (t) => {
  const r = await run(t, { "test/nested.test.js": nested });

  const s = full(r);
  const e = oneExecution(s, existing);
  const cases = new Map(testCasesOf(s, e.id).map((c) => [c.full_title, c]));
  const summary = (title: string): unknown[] => [
    cases.get(title)?.outcome,
    cases.get(title)?.finding_ids.length,
  ];
  assert.deepEqual(summary("top level"), ["failed", 0]);
  assert.deepEqual(summary("top level sub test"), ["failed", 1]);
  const inv = inventoryOf(s, packageContext(s).id);
  assert.equal(inv.failed, 2, "the pass rate counts both, as it did");
  assert.equal(inv.passed, 1);
});

test("a test that fails for a reason of its own keeps its Finding next to its failing subtest", async (t) => {
  const r = await run(t, {
    "test/both.test.js": `
const { test } = require("node:test");

test("top level", async (t) => {
  await t.test("sub test", () => {
    throw new Error("sub test is broken");
  });
  throw new Error("the parent is broken too");
});
`,
  });

  const fs = failures(full(r));
  assert.deepEqual(fs.map((f) => f.reproduction.test?.full_title).sort(), [
    "top level",
    "top level sub test",
  ]);
  assert.equal(
    fs.find((f) => f.reproduction.test?.full_title === "top level")
      ?.reproduction.test?.native_command_scope,
    "test",
  );
});

test("a test of the top level is re-run by its name alone, as a test in a describe block is by its full title", async (t) => {
  const r = await run(t, {
    "test/plain.test.js": `
const { test, describe, it } = require("node:test");

test("adds", () => {
  throw new Error("adds is broken");
});
describe("math", () => {
  it("subtracts", () => {
    throw new Error("subtracts is broken");
  });
});
`,
  });

  const byTitle = new Map(
    failures(full(r)).map((f) => [f.reproduction.test?.full_title, f]),
  );
  assert.deepEqual(byTitle.get("adds")?.reproduction.test, {
    runner: "node:test",
    file: "test/plain.test.js",
    full_title: "adds",
    native_command: [
      "node",
      "--test",
      "--test-name-pattern=^adds$",
      "test/plain.test.js",
    ],
    native_command_scope: "test",
  });
  const sub = byTitle.get("math subtracts")?.reproduction.test;
  assert.equal(
    sub?.native_command.includes("--test-name-pattern=^math subtracts$"),
    true,
  );
  assert.equal(sub.native_command_scope, "test");
});

test("two tests with one name cannot be addressed one by one: the command runs the file and says so", async (t) => {
  const r = await run(t, {
    "test/dup.test.js": `
const { test } = require("node:test");

test("adds", () => {});
test("adds", () => {
  throw new Error("the second adds is broken");
});
`,
  });

  const fs = failures(full(r));
  assert.equal(fs.length, 1);
  assert.deepEqual(fs[0]?.reproduction.test?.native_command, [
    "node",
    "--test",
    "test/dup.test.js",
  ]);
  assert.equal(fs[0].reproduction.test.native_command_scope, "file");
});

test("a subtest of a test that has a namesake is re-run by its file", async (t) => {
  const r = await run(t, {
    "test/twins.test.js": `
const { test } = require("node:test");

test("twin", async (t) => {
  await t.test("sub test", () => {
    throw new Error("sub test is broken");
  });
});
test("twin", () => {});
`,
  });

  const fs = failures(full(r));
  assert.equal(fs.length, 1);
  assert.deepEqual(fs[0]?.reproduction.test?.native_command, [
    "node",
    "--test",
    "test/twins.test.js",
  ]);
  assert.equal(fs[0].reproduction.test.native_command_scope, "file");
});
