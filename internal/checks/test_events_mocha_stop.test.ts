// Helper seam for the stop of a Mocha process that does not exit (spec 17,
// ticket 04; finding T3): the reporter js/mocha-reporter.js runs in the real
// Mocha, the development dependency of the repository, on a project whose test
// file leaves a server open. The reporter's timer is shortened through
// JSPF_EXIT_AFTER_MS, the way the event file's path reaches it; a Run never
// sets it, and the reporter's own default is 30 seconds.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { type Cleanup, tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { mochaBin, mochaReporterSource } from "./mocha.testutil.ts";
import { parseTestEvents, type SuiteEvents } from "./test_events.ts";
import { planMochaArgs } from "./tests_existing.ts";

// How long a run may take before the test calls it a hang. A reporter that
// does not end the process would make Mocha wait for the open server forever.
const hangMs = 60_000;

const openServer = `
const server = require("node:net").createServer().listen(0);
`;

interface Stopped {
  status: number | null;
  signal: NodeJS.Signals | null;
  events: SuiteEvents;
  stderr: string;
  /** coverage is the number of V8 coverage files Node wrote. */
  coverage: number;
  marker: string;
  elapsedMs: number;
}

function runMocha(
  t: Cleanup,
  project: Record<string, string>,
  exitAfterMs: string | undefined,
  extraEnv: Record<string, string> = {},
): Stopped {
  const root = tempDir(t);
  writeFiles(root, { "package.json": `{ "name": "p" }\n`, ...project });
  const reporter = join(root, "mocha-reporter.js");
  writeFileSync(reporter, mochaReporterSource);
  const eventFile = join(root, "events.jsonl");
  const coverageDir = join(root, "v8");
  const marker = "jspf-end-marker-for-this-test";
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    JSPF_EVENTS: eventFile,
    JSPF_END_MARKER: marker,
    NODE_V8_COVERAGE: coverageDir,
    ...extraEnv,
  };
  if (exitAfterMs !== undefined) {
    env.JSPF_EXIT_AFTER_MS = exitAfterMs;
  }
  const started = Date.now();
  const r = spawnSync(
    process.execPath,
    [mochaBin, ...planMochaArgs(["test/*.test.js"], reporter).args],
    { cwd: root, env, encoding: "utf8", timeout: hangMs },
  );
  const elapsedMs = Date.now() - started;
  let coverage = 0;
  try {
    coverage = readdirSync(coverageDir).filter((f) =>
      f.endsWith(".json"),
    ).length;
  } catch {
    // Node wrote nothing.
  }
  return {
    status: r.status,
    signal: r.signal,
    events: parseTestEvents(readFileSync(eventFile)),
    stderr: r.stderr,
    coverage,
    marker,
    elapsedMs,
  };
}

test("a test file that leaves a server open: the reporter ends the process with exit code 0 when every test passed, and Node writes its coverage data", (t) => {
  const r = runMocha(
    t,
    { "test/open.test.js": `${openServer}\nit("passes", () => {});\n` },
    "500",
  );

  assert.equal(r.signal, null, "the process was killed: it never ended");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.events.ended, true);
  assert.equal(r.events.forcedExit, true);
  assert.equal(r.events.resourcesKnown, true);
  assert.ok(
    r.events.resources.includes("TCPServerWrap"),
    `the open resources: ${JSON.stringify(r.events.resources)}`,
  );
  assert.equal(r.events.tests.filter((x) => x.outcome === "passed").length, 1);
  assert.ok(r.coverage > 0, "Node wrote no coverage data");
  assert.equal(r.stderr.split(r.marker).length - 1, 1, "one end marker");
});

test("a failed test: the reporter ends the process with the runner's failure code", (t) => {
  const r = runMocha(
    t,
    {
      "test/open.test.js": `${openServer}
it("fails", () => { throw new Error("one"); });
it("fails too", () => { throw new Error("two"); });
it("passes", () => {});
`,
    },
    "500",
  );

  assert.equal(r.signal, null, "the process was killed: it never ended");
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.events.forcedExit, true);
  assert.ok(r.coverage > 0, "Node wrote no coverage data");
});

test("a project that replaces setTimeout and process.exit in its hooks is still ended by the reporter", (t) => {
  const r = runMocha(
    t,
    {
      "test/open.test.js": `${openServer}
before(() => {
  global.setTimeout = () => { throw new Error("fake timers"); };
  process.exit = () => {};
});
it("passes", () => {});
`,
    },
    "500",
  );

  assert.equal(r.signal, null, "the process was killed: it never ended");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.events.forcedExit, true);
});

test("a project without an open handle exits at once: the timer does not hold the process", (t) => {
  // The timer is far longer than the test's own limit: a process that waited
  // for it would be killed by the limit and have no exit code.
  const r = runMocha(
    t,
    { "test/ok.test.js": `it("passes", () => {});\n` },
    String(hangMs * 10),
  );

  assert.equal(r.signal, null, "the process waited for the timer");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.events.ended, true);
  assert.equal(r.events.forcedExit, false);
  assert.ok(r.elapsedMs < hangMs / 2, `took ${String(r.elapsedMs)} ms`);
  assert.ok(r.coverage > 0, "Node wrote no coverage data");
});

test("a project without an open handle and without JSPF_EXIT_AFTER_MS also exits at once", (t) => {
  const r = runMocha(
    t,
    { "test/ok.test.js": `it("passes", () => {});\n` },
    undefined,
  );

  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.events.forcedExit, false);
  assert.ok(r.elapsedMs < hangMs / 2, `took ${String(r.elapsedMs)} ms`);
});
