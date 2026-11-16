// Seam A (spec 22, ticket 17; finding G12): list-checks shows, per Suite, the
// command that the Run starts in the Suite's container, as an argument list in
// JSON and as a code span in Markdown, and a Run's Suite container gets exactly
// that command.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { call } from "./cli.testutil.ts";
import { listChecksJSON, testdataProject } from "./listchecks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

/** suiteCommandOfRun is the command words of the Suite container that a Run started, from the stand-in's record of its docker calls. */
async function suiteCommandOfRun(
  t: TestContext,
  project: string,
  listed: string[],
  scenario: Scenario,
): Promise<string[]> {
  const original = copyProject(t, project);
  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    scenario,
  );
  assert.notEqual(r.reportDir, "", r.stderr);
  const starts = r.docker
    .calls()
    .filter(
      (c) => c.includes("--name") && c.some((w) => w.endsWith("-tests-c-0002")),
    );
  assert.equal(starts.length > 0, true, r.docker.lines().join("\n"));
  for (const c of starts) {
    const tail = c.slice(c.length - listed.length);
    assert.deepEqual(tail, listed, c.join(" "));
  }
  const command = r.report.checks.find(
    (c) => c.check_id === "tests.existing",
  )?.command;
  assert.deepEqual(command, listed);
  return listed;
}

test("list-checks shows the node:test command of a Suite, and the Run's container gets exactly it", async (t) => {
  const l = await listChecksJSON(
    t,
    testdataProject("node-test"),
    "--format",
    "json",
  );

  const suite = l.contexts.find((c) => c.kind === "package")?.tests?.suites[0];
  assert.ok(suite);
  assert.equal(suite.runner, "node:test");
  assert.equal(suite.command[0], "node");
  assert.ok(
    suite.command.includes("--test-reporter=/jspf/node-test-reporter.js"),
    suite.command.join(" "),
  );
  await suiteCommandOfRun(t, "node-test", suite.command, {});
});

test("list-checks shows the Mocha command of a Suite, and the Run's container gets exactly it", async (t) => {
  const l = await listChecksJSON(
    t,
    testdataProject("clean-mocha"),
    "--format",
    "json",
  );

  const suite = l.contexts.find((c) => c.kind === "package")?.tests?.suites[0];
  assert.ok(suite);
  assert.equal(suite.runner, "mocha");
  assert.deepEqual(suite.command.slice(0, 2), [
    "node",
    "/work/node_modules/mocha/bin/mocha.js",
  ]);
  assert.deepEqual(suite.command.slice(-4), [
    "--reporter",
    "/jspf/mocha-reporter.js",
    "--no-bail",
    "--no-dry-run",
  ]);
  await suiteCommandOfRun(t, "clean-mocha", suite.command, {
    containers: [installedMocha],
  });
});

test("the Markdown table shows the command of a Suite as a code span", async (t) => {
  const r = await call(
    noDocker(t),
    "list-checks",
    testdataProject("clean-mocha"),
  );

  assert.equal(r.code, 0, r.stderr);
  const row =
    r.stdout
      .split("\n")
      .find((l) => l.startsWith("| C-0002 | `scripts.test`")) ?? "";
  assert.ok(row.includes("`node /work/node_modules/mocha/bin/mocha.js "), row);
  assert.ok(row.includes("--reporter /jspf/mocha-reporter.js"), row);
});
