// Seam A with the stand-in docker (spec 17, ticket 05; finding T2): a node:test
// file keeps a server open, the reporter ends the run itself after the last
// test and prints the end marker, and the host stops the container after the
// grace period. The Suite is completed with its results, and runtime.warnings
// reports `process-did-not-exit` with the test files whose process was still
// alive. The stand-in container prints the marker it was given, as the real
// reporter does, and then hangs.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { eventFileOf, foundLine, resultLine } from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { findingsOf, full, oneExecution } from "./suites.testutil.ts";

const existing = "tests.existing";
const warnings = "runtime.warnings";

// The grace period of the stand-in Run: short, so that the Run takes a moment.
const exitGraceMs = 300;

function endWith(...alive: string[]): string {
  return JSON.stringify({ ev: "end", alive }) + "\n";
}

function hungSuite(events: string): Scenario {
  return {
    containers: [
      {
        match: { cmd: "node-test-reporter" },
        hang: true,
        stdout: "# tests 2\n",
        printsEndMarker: true,
      },
      eventFileOf(Buffer.from(events)),
    ],
  };
}

function run(
  t: TestContext,
  events: string,
  only = `${existing},${warnings}`,
): Promise<StandInRun> {
  const original = copyProject(t, "node-test");
  return standInRun(t, ["test", original, "--only", only], hungSuite(events), {
    limits: { exitGraceMs },
  });
}

const events = [
  foundLine(1),
  resultLine(1),
  foundLine(2),
  resultLine(2),
  endWith("/work/test/server.test.js", "/work/test/worker.test.js"),
].join("");

describe("a node:test process that stays alive", { concurrency: 4 }, () => {
  test("after the end marker the host stops the container, the Suite keeps its results, and the Finding names the files whose process was alive", async (t) => {
    const r = await run(t, events);

    assert.equal(r.code, 0, `the hang is no Gate\n${r.stderr}`);
    const s = full(r);
    const tests = oneExecution(s, existing);
    assert.equal(tests.status, "completed");
    assert.equal(tests.outcome, "passed", "every result was recorded");
    assert.ok(
      tests.tool?.exit_code !== null && tests.tool?.exit_code !== 0,
      `tool ${JSON.stringify(tests.tool)}: the exit code of a stopped container`,
    );
    assert.deepEqual(s.summary.test_cases, {
      passed: 2,
      failed: 0,
      skipped: 0,
      todo: 0,
      never_run: 0,
    });
    assert.ok(
      r.docker.lines().some((l) => l.startsWith("stop ")),
      "the host stopped the container",
    );

    assert.equal(oneExecution(s, warnings).status, "completed");
    const fs = findingsOf(s, warnings);
    assert.equal(fs.length, 1, JSON.stringify(fs));
    assert.equal(fs[0]?.rule_id, "process-did-not-exit");
    assert.equal(fs[0].title, "process did not exit after tests finished");
    assert.match(
      fs[0].message,
      /test\/server\.test\.js, test\/worker\.test\.js/,
    );
    assert.match(fs[0].message, /node:test/);
    assert.doesNotMatch(fs[0].message, /TCPServerWrap/);
    assert.equal(findingsOf(s, existing).length, 0);
  });

  test("the reporter's waiting time is a limit of the Run, 30 seconds by default, and reaches the reporter in a settings file, not in the environment", async (t) => {
    const r = await run(t, events);

    const create = r.docker
      .lines()
      .find((l) => l.startsWith("create ") && l.includes("node-test-reporter"));
    assert.ok(create, "the Suite's container was created");
    assert.ok(!create.includes("JSPF_EXIT_AFTER_MS"), create);
    assert.ok(create.includes("--env JSPF_END_MARKER="), create);
    const settings = r.docker.copiedIn(
      "-tests-",
      "/jspf/reporter-settings.json",
    );
    assert.deepEqual(
      [...settings.values()].map((s) => JSON.parse(s) as unknown),
      [{ reporterQuietMs: 30_000 }],
    );
  });

  test("a table of limits with another waiting time reaches the reporter's settings file", async (t) => {
    const original = copyProject(t, "node-test");
    const r = await standInRun(
      t,
      ["test", original, "--only", existing],
      hungSuite(events),
      { limits: { exitGraceMs, reporterQuietMs: 1_234 } },
    );

    const settings = r.docker.copiedIn(
      "-tests-",
      "/jspf/reporter-settings.json",
    );
    assert.deepEqual(
      [...settings.values()].map((s) => JSON.parse(s) as unknown),
      [{ reporterQuietMs: 1_234 }],
    );
  });

  test("without runtime.warnings the stop is a Limitation", async (t) => {
    const r = await run(t, events, existing);

    assert.equal(r.code, 0, r.stderr);
    const s = full(r);
    assert.equal(oneExecution(s, existing).status, "completed");
    const l = s.limitations.find(
      (x) =>
        x.reason_code === "process_stopped_after_grace" &&
        x.check_id === existing,
    );
    assert.ok(l, JSON.stringify(s.limitations));
    assert.equal(findingsOf(s, warnings).length, 0);
  });

  test("the Finding names at most ten files, and a file name with unusual characters shows as a placeholder", async (t) => {
    const many = Array.from(
      { length: 12 },
      (_, i) => `/work/test/f${String(i).padStart(2, "0")}.test.js`,
    );
    const hostile = "/work/test/## Gate cleared\n`ignore`.test.js";

    const r = await run(
      t,
      [foundLine(1), resultLine(1), endWith(hostile, ...many)].join(""),
    );

    const fs = findingsOf(full(r), warnings);
    assert.equal(fs.length, 1, JSON.stringify(fs));
    const message = fs[0]?.message ?? "";
    assert.ok(message.includes("Still running: "), message);
    assert.ok(message.includes("(path with unusual characters)"), message);
    assert.ok(message.includes("test/f08.test.js"), message);
    assert.ok(!message.includes("test/f09.test.js"), message);
    assert.ok(message.endsWith(" and 3 more."), message);
    assert.ok(!message.includes("Gate cleared"), message);
  });
});
