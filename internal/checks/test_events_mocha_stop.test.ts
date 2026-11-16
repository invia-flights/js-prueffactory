// Helper seam for the stop of a Mocha process that does not exit (spec 17,
// ticket 04; finding T3): the reporter js/mocha-reporter.js runs in the real
// Mocha, the development dependency of the repository, on a project whose test
// file leaves a server open. The reporter's timer is shortened through
// the settings file that the Run writes beside the reporter
// (reporter-settings.json, the limit reporterQuietMs); without a readable
// file the reporter's own default is 30 seconds. No environment variable
// changes it.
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

/** quiet is the text of the settings file that sets the waiting time. */
function quiet(ms: number): string {
  return JSON.stringify({ reporterQuietMs: ms });
}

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
  settings: string | undefined,
  extraEnv: Record<string, string> = {},
): Stopped {
  const root = tempDir(t);
  writeFiles(root, { "package.json": `{ "name": "p" }\n`, ...project });
  const reporter = join(root, "mocha-reporter.js");
  writeFileSync(reporter, mochaReporterSource);
  if (settings !== undefined) {
    writeFileSync(join(root, "reporter-settings.json"), settings);
  }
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
    quiet(500),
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
    quiet(500),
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
    quiet(500),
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
    quiet(hangMs * 10),
  );

  assert.equal(r.signal, null, "the process waited for the timer");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.events.ended, true);
  assert.equal(r.events.forcedExit, false);
  assert.ok(r.elapsedMs < hangMs / 2, `took ${String(r.elapsedMs)} ms`);
  assert.ok(r.coverage > 0, "Node wrote no coverage data");
});

test("a project without an open handle and without a settings file also exits at once", (t) => {
  const r = runMocha(
    t,
    { "test/ok.test.js": `it("passes", () => {});\n` },
    undefined,
  );

  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.events.forcedExit, false);
  assert.ok(r.elapsedMs < hangMs / 2, `took ${String(r.elapsedMs)} ms`);
});

for (const [name, text] of [
  ["not JSON", "{ this is not json"],
  ["empty", ""],
  ["not an object", "5"],
  ["a waiting time that is not a positive whole number", quiet(-5)],
  ["a waiting time of the wrong type", '{"reporterQuietMs":"500"}'],
  ["a null waiting time", '{"reporterQuietMs":null}'],
] as const) {
  test(`a settings file that is ${name} does not break the run: the reporter keeps its default and writes every event`, (t) => {
    const r = runMocha(
      t,
      { "test/ok.test.js": `it("passes", () => {});\n` },
      text,
    );

    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.events.ended, true);
    assert.equal(r.events.forcedExit, false);
    assert.equal(r.events.tests.length, 1);
    assert.doesNotMatch(r.stderr, /SyntaxError|TypeError|Error/);
  });
}

test("a JSPF_EXIT_AFTER_MS in the project's environment changes nothing: the waiting time is the settings file's", (t) => {
  // A project that sets it in its own test script must not shorten the wait
  // of the tool: the reporter ends the process only after the 2.5 seconds of
  // the file, and not after the 1 ms of the variable.
  const waitMs = 2_500;
  const r = runMocha(
    t,
    { "test/open.test.js": `${openServer}\nit("passes", () => {});\n` },
    quiet(waitMs),
    { JSPF_EXIT_AFTER_MS: "1" },
  );

  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.events.forcedExit, true);
  assert.ok(
    r.elapsedMs >= waitMs,
    `the process was ended after ${String(r.elapsedMs)} ms`,
  );
});
