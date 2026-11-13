// Helper seam for the two test reporters (spec 17, ticket 02; T1, T10): a
// project's own code can make a write to the event file fail for a while, as
// a file system mock does between its beforeEach and afterEach, or replace
// process.env. The reporter must still deliver every event, in order, and
// still end the run. The Mocha tests run the real Mocha of the repository;
// the node:test tests run `node --test` without a process per file, so that
// the project's hooks run in the reporter's own process; a few cases that
// real runners cannot produce use a stand-in runner. The real reader
// (parseTestEvents) turns the event file into what a Report shows.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import {
  mochaBin,
  mochaReporterSource,
  runNode,
  type Ran,
} from "./mocha.testutil.ts";
import { parseTestEvents, type SuiteEvents } from "./test_events.ts";
import { planMochaArgs } from "./tests_existing.ts";

const nodeTestReporterSource = readFileSync(
  new URL("js/node-test-reporter.js", import.meta.url),
);

const marker = "jspf-end-marker-for-this-test";

interface Written {
  /** lines are the events in the file, as they were written. */
  lines: Record<string, unknown>[];
  events: SuiteEvents;
  ran: Ran;
  root: string;
}

function readEvents(root: string): {
  lines: Record<string, unknown>[];
  raw: Buffer;
} {
  const file = join(root, "events.jsonl");
  const raw = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
  const lines = raw
    .toString("utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { lines, raw };
}

/** runMocha runs the real Mocha with the reporter on a project of these files. */
function runMocha(t: TestContext, project: Record<string, string>): Written {
  const root = tempDir(t);
  writeFiles(root, {
    "package.json": `{ "name": "p", "private": true }\n`,
    ...project,
  });
  const reporter = join(root, "mocha-reporter.js");
  writeFileSync(reporter, mochaReporterSource);
  const ran = runNode(
    root,
    [mochaBin, ...planMochaArgs(["test/*.test.js"], reporter).args],
    { JSPF_EVENTS: join(root, "events.jsonl"), JSPF_END_MARKER: marker },
  );
  const { lines, raw } = readEvents(root);
  return { lines, events: parseTestEvents(raw), ran, root };
}

/** runNodeTest runs `node --test` with the reporter, every file in this one process. */
function runNodeTest(t: TestContext, project: Record<string, string>): Written {
  const root = tempDir(t);
  writeFiles(root, {
    "package.json": `{ "name": "p", "private": true }\n`,
    ...project,
  });
  writeFileSync(join(root, "node-test-reporter.js"), nodeTestReporterSource);
  const r = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-isolation=none",
      `--test-reporter=${join(root, "node-test-reporter.js")}`,
      "--test-reporter-destination=stdout",
      "test/a.test.js",
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        JSPF_EVENTS: join(root, "events.jsonl"),
        JSPF_END_MARKER: marker,
      },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  const { lines, raw } = readEvents(root);
  return {
    lines,
    events: parseTestEvents(raw),
    ran: { status: r.status, stdout: r.stdout, stderr: r.stderr },
    root,
  };
}

// What a project's code does: writes fail between beforeEach and afterEach, as
// they do under a file system mock, and a test inside fails.
const fsMockHooks = `
const fs = require("node:fs");
const real = {
  writeSync: fs.writeSync,
  writeFileSync: fs.writeFileSync,
  appendFileSync: fs.appendFileSync,
};
const refuse = () => {
  throw Object.assign(new Error("EBADF: bad file descriptor, write"), { code: "EBADF" });
};
`;

const mochaMockedFileSystem = `${fsMockHooks}
beforeEach(() => {
  fs.writeSync = refuse;
  fs.writeFileSync = refuse;
  fs.appendFileSync = refuse;
});
afterEach(() => Object.assign(fs, real));

describe("with a mocked file system", () => {
  it("passes first", () => {});
  it("fails while the file system is mocked", () => {
    throw new Error("disk mock boom");
  });
  it("passes last", () => {});
});
`;

/**
 * unstacked is an event without what differs between two runs of the same
 * project: the stack of its error, which holds the folder, and its duration.
 */
function unstacked(line: Record<string, unknown>): Record<string, unknown> {
  const err = line.err as Record<string, unknown> | null | undefined;
  return {
    ...line,
    duration: undefined,
    err: err ? { ...err, stack: undefined } : err,
  };
}

function resultsOf(lines: Record<string, unknown>[]): string[] {
  return lines
    .filter((l) => l.ev === "result")
    .map((l) => `${String(l.title)}:${String(l.outcome)}`);
}

test("Mocha: a failing test that runs while a file system mock is active is in the Report with title, file and error", (t) => {
  const { events, lines, ran, root } = runMocha(t, {
    "test/a.test.js": mochaMockedFileSystem,
  });

  assert.equal(ran.status, 1, ran.stderr);
  const failed = events.tests.filter((x) => x.outcome === "failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.title, "fails while the file system is mocked");
  assert.equal(failed[0].file, join(root, "test/a.test.js"));
  assert.equal(failed[0].err?.message, "disk mock boom");
  // Every event arrives, and in the order the runner had them.
  assert.deepEqual(resultsOf(lines), [
    "passes first:passed",
    "fails while the file system is mocked:failed",
    "passes last:passed",
  ]);
  assert.equal(lines.at(-1)?.ev, "end");
  assert.equal(events.ended, true);
});

test("Mocha: a hook that replaces process.env does not hide the end of the run", (t) => {
  const { events, ran } = runMocha(t, {
    "test/a.test.js": `
beforeEach(() => {
  process.env = { PATH: process.env.PATH };
});
it("passes", () => {});
it("fails", () => {
  throw new Error("env boom");
});
`,
  });

  assert.equal(ran.status, 1, ran.stderr);
  assert.equal(events.ended, true, "the end event is written");
  assert.equal(
    ran.stderr.includes(marker),
    true,
    "the end marker is written to stderr",
  );
  assert.equal(events.tests.filter((x) => x.outcome === "failed").length, 1);
});

test("node:test: a hook that replaces process.env does not hide the end of the run", (t) => {
  const { events, ran } = runNodeTest(t, {
    "test/a.test.js": `
const { it, beforeEach } = require("node:test");
beforeEach(() => {
  process.env = { PATH: process.env.PATH };
});
it("passes", () => {});
it("fails", () => {
  throw new Error("env boom");
});
`,
  });

  assert.equal(ran.status, 1, ran.stderr);
  assert.equal(events.ended, true, "the end event is written");
  assert.equal(ran.stderr.includes(marker), true, "the end marker is written");
  assert.equal(events.tests.filter((x) => x.outcome === "failed").length, 1);
});

test("node:test: an error that cannot be read arrives as a failed test whose details were lost", (t) => {
  const { events, lines, ran } = runNodeTest(t, {
    "test/a.test.js": `
const { it } = require("node:test");
it("throws a strange error", () => {
  const err = new Error("strange");
  Object.defineProperty(err, "expected", {
    get() {
      throw new Error("no expected value for you");
    },
  });
  throw err;
});
it("passes", () => {});
`,
  });

  assert.equal(ran.status, 1, ran.stderr);
  assert.deepEqual(resultsOf(lines), [
    "throws a strange error:failed",
    "passes:passed",
  ]);
  const failed = events.tests.filter((x) => x.outcome === "failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.title, "throws a strange error");
  assert.match(failed[0].err?.message ?? "", /details .*lost/i);
});

// A stand-in for the runner and a stub of the file system, for what a real
// runner does not hand over: a write that fails for a number of events, a
// queue that fills, an error that cannot be read.
interface Drive {
  /** failFirst is how many writes to the event file fail at the start. */
  failFirst?: number;
  /** failUntil is when the writes work again: never, the end event, or the exit. */
  failUntil?: "never" | "end" | "exit";
  tests?: number;
  titleLength?: number;
  /** strangeError makes the error of the failing test one with a message that throws. */
  strangeError?: boolean;
  /** failingTest is the number (1-based) of the test that fails, or 0. */
  failingTest?: number;
}

function driver(reporterFile: string): string {
  return `
const fs = require("fs");
const { EventEmitter } = require("events");
const cfg = JSON.parse(process.env.DRIVE);

let eventsFd = -1;
const realOpen = fs.openSync;
fs.openSync = function (file) {
  const fd = realOpen.apply(this, arguments);
  if (file === process.env.JSPF_EVENTS) eventsFd = fd;
  return fd;
};
let broken = cfg.failUntil !== undefined;
let failed = 0;
const realWrite = fs.writeSync;
fs.writeSync = function (fd) {
  if (fd === eventsFd && (broken || failed < (cfg.failFirst || 0))) {
    failed += 1;
    throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
  }
  return realWrite.apply(this, arguments);
};
process.on("exit", () => {
  if (cfg.failUntil === "exit") broken = false;
});
process.exitCode = 3;

const Reporter = require(${JSON.stringify(reporterFile)});
const runner = new EventEmitter();
const root = { root: true, tests: [], suites: [] };
const tests = [];
for (let i = 1; i <= (cfg.tests || 3); i++) {
  const title = "test " + i + (cfg.titleLength ? "x".repeat(cfg.titleLength) : "");
  tests.push({ title, file: "/p/a.test.js", parent: root, duration: 1, type: "test" });
}
root.tests = tests;
runner.suite = root;
new Reporter(runner);
tests.forEach((test, i) => {
  if (cfg.failingTest === i + 1) {
    const err = new Error("boom");
    if (cfg.strangeError) {
      Object.defineProperty(err, "message", {
        get() { throw new Error("no message for you"); },
      });
    }
    runner.emit("fail", test, err);
  } else {
    runner.emit("pass", test);
  }
});
if (cfg.failUntil === "end") broken = false;
runner.emit("end");
`;
}

function drive(t: TestContext, cfg: Drive): Written {
  const root = tempDir(t);
  const reporter = join(root, "mocha-reporter.js");
  writeFileSync(reporter, mochaReporterSource);
  const script = join(root, "driver.js");
  writeFileSync(script, driver(reporter));
  const ran = runNode(root, [script], {
    JSPF_EVENTS: join(root, "events.jsonl"),
    DRIVE: JSON.stringify(cfg),
  });
  const { lines, raw } = readEvents(root);
  return { lines, events: parseTestEvents(raw), ran, root };
}

test("Mocha reporter: writes that fail for three events and then work leave every event in the file, in order", (t) => {
  const steady = drive(t, { failingTest: 2 });
  const flaky = drive(t, { failFirst: 3, failingTest: 2 });

  assert.equal(steady.ran.status, 3, steady.ran.stderr);
  assert.equal(steady.lines.length, 7, "three found, three results, the end");
  assert.deepEqual(flaky.lines.map(unstacked), steady.lines.map(unstacked));
  assert.equal(flaky.ran.status, 3, "the exit code of the runner is kept");
  assert.equal(flaky.ran.stderr, "", "nothing is printed");
});

test("Mocha reporter: events written while every write fails reach the file when the writes work again, at the end of the run", (t) => {
  const steady = drive(t, { failingTest: 2 });
  const late = drive(t, { failUntil: "end", failingTest: 2 });

  assert.deepEqual(late.lines.map(unstacked), steady.lines.map(unstacked));
});

test("Mocha reporter: events that were never written are written when the process exits", (t) => {
  const steady = drive(t, { failingTest: 2 });
  const atExit = drive(t, { failUntil: "exit", failingTest: 2 });

  assert.deepEqual(atExit.lines.map(unstacked), steady.lines.map(unstacked));
});

test("Mocha reporter: writes that never work again do not make the reporter throw, and the process keeps the exit code of the runner", (t) => {
  const run = drive(t, { failUntil: "never", failingTest: 2 });

  assert.equal(run.ran.status, 3, run.ran.stderr);
  assert.equal(run.ran.stderr, "");
  assert.equal(run.lines.length, 0);
});

test("Mocha reporter: an error that cannot be read arrives as a failed test whose details were lost, with its title and ID", (t) => {
  const run = drive(t, { failingTest: 2, strangeError: true });

  assert.equal(run.ran.status, 3, run.ran.stderr);
  const result = run.lines.find(
    (l) => l.ev === "result" && l.outcome === "failed",
  );
  assert.equal(result?.id, 2);
  assert.equal(result.title, "test 2");
  const failed = run.events.tests.filter((x) => x.outcome === "failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.title, "test 2");
  assert.match(failed[0].err?.message ?? "", /details .*lost/i);
  // The other tests are not touched.
  assert.equal(
    run.events.tests.filter((x) => x.outcome === "passed").length,
    2,
  );
  assert.equal(run.events.ended, true);
});

test("Mocha reporter: a queue that reaches 16 MiB drops the later events, and the reporter keeps running to the end event", (t) => {
  // Each found event holds a title and a full title of 16 KiB.
  const tests = 800;
  const run = drive(t, {
    failUntil: "end",
    tests,
    titleLength: 100_000,
    failingTest: 0,
  });

  assert.equal(run.ran.status, 3, run.ran.stderr);
  assert.equal(run.lines.at(-1)?.ev, "end", "the end event is not dropped");
  const found = run.lines.filter((l) => l.ev === "found");
  assert.ok(found.length > 100, `${String(found.length)} events were kept`);
  assert.ok(found.length < tests, "the later events were dropped");
  // What is kept is the start of the stream, in order.
  assert.deepEqual(
    found.map((l) => l.id),
    found.map((_, i) => i + 1),
  );
  assert.equal(run.lines.filter((l) => l.ev === "result").length, 0);
  assert.equal(run.events.ended, true);
});

test("node:test reporter: writes that fail for three events and then work leave every event in the file, in order", (t) => {
  const root = tempDir(t);
  writeFiles(root, {
    "package.json": `{ "name": "p", "private": true }\n`,
    // node loads the reporter before a preload runs, so the preload finds the
    // reporter's writes by their content.
    "preload.js": `
const fs = require("fs");
let failed = 0;
const realWrite = fs.writeSync;
fs.writeSync = function (target, data) {
  if (
    typeof data === "string" &&
    data.startsWith('{"ev":') &&
    failed < Number(process.env.FAIL_FIRST)
  ) {
    failed += 1;
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  }
  return realWrite.apply(this, arguments);
};
`,
    "test/a.test.js": `
const { it, describe } = require("node:test");
describe("suite", () => {
  it("one", () => {});
  it("two", () => {
    throw new Error("two boom");
  });
  it("three", () => {});
});
`,
  });
  writeFileSync(join(root, "node-test-reporter.js"), nodeTestReporterSource);
  const run = (failFirst: number): Record<string, unknown>[] => {
    const file = join(root, `events-${String(failFirst)}.jsonl`);
    const r = spawnSync(
      process.execPath,
      [
        "--require",
        join(root, "preload.js"),
        "--test",
        "--test-isolation=none",
        `--test-reporter=${join(root, "node-test-reporter.js")}`,
        "--test-reporter-destination=stdout",
        "test/a.test.js",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          JSPF_EVENTS: file,
          FAIL_FIRST: String(failFirst),
        },
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    assert.equal(r.status, 1, r.stderr);
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  };

  const steady = run(0);
  const flaky = run(3);

  assert.ok(steady.length >= 7, "found and result events and the end");
  assert.deepEqual(flaky.map(unstacked), steady.map(unstacked));
});
