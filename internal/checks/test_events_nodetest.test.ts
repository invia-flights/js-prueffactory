// Helper seam for node:test (spec 23, ticket 04; R5, T15): the reporter
// js/node-test-reporter.js runs under the host's Node in a small project that
// the test writes, and the real reader (parseTestEvents) reads the event file
// it wrote. The other tests of the reader feed it lines written by hand;
// these two meet in one test, so a field that the writer renames and the
// reader does not follow fails here and not only in a Docker test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { parseTestEvents, type SuiteEvents } from "./test_events.ts";

// The helper is a CommonJS script that the Check copies into the container,
// outside this package's "type": "module". The test copies it into the
// project's own folder for the same reason.
const reporterSource = readFileSync(
  new URL("js/node-test-reporter.js", import.meta.url),
);

// A title with a line break, a quote, a backtick, a backslash, a template
// placeholder, a bidirectional override and an escape sequence.
const hostileTitle = 'quote " tick ` back \\ ${x} ‮ rlo \u001b[31m\nsecond';

const files: Record<string, string> = {
  "package.json": `{ "name": "p", "private": true }\n`,
  "test/basic.test.js": `
const { test, describe, it } = require("node:test");
const assert = require("node:assert/strict");

test("adds", () => {});
test("subtracts", () => {
  assert.equal(5, 6);
});
test("skipped one", { skip: true }, () => {});
test("todo one", { todo: true }, () => {});
describe("outer", () => {
  describe("inner", () => {
    it("deep passes", () => {});
    it("deep fails", () => {
      throw new Error("deep boom");
    });
  });
});
test(${JSON.stringify(hostileTitle)}, () => {});
`,
  "test/hook.test.js": `
const { describe, it, beforeEach } = require("node:test");

describe("hooked", () => {
  beforeEach(() => {
    throw new Error("hook boom");
  });
  it("never runs", () => {});
});
`,
  "test/broken.test.js": `const x = ;\n`,
};

interface Written {
  events: SuiteEvents;
  root: string;
  endMarkerSeen: boolean;
}

function runReporter(t: TestContext): Written {
  const root = tempDir(t);
  writeFiles(root, files);
  const reporter = join(root, "node-test-reporter.js");
  writeFileSync(reporter, reporterSource);
  const eventFile = join(root, "events.jsonl");
  const marker = "jspf-end-marker-for-this-test";
  const r = spawnSync(
    process.execPath,
    [
      "--test",
      `--test-reporter=${reporter}`,
      "--test-reporter-destination=stdout",
      "test/basic.test.js",
      "test/hook.test.js",
      "test/broken.test.js",
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        JSPF_EVENTS: eventFile,
        JSPF_END_MARKER: marker,
      },
      encoding: "utf8",
    },
  );
  // Some tests of the project fail on purpose, so the exit code is 1.
  assert.equal(r.status, 1, r.stderr);
  return {
    events: parseTestEvents(readFileSync(eventFile)),
    root: realpathSync(root),
    endMarkerSeen: r.stderr.includes(marker),
  };
}

function testOf(events: SuiteEvents, title: string) {
  const found = events.tests.filter((x) => x.title === title);
  assert.equal(found.length, 1, `one test titled ${JSON.stringify(title)}`);
  const rec = found[0];
  assert.ok(rec);
  return rec;
}

test("the reader reads the names, outcomes, errors and files that the node:test reporter wrote", (t) => {
  const { events, root, endMarkerSeen } = runReporter(t);

  assert.equal(events.started, true);
  assert.equal(events.ended, true);
  assert.equal(endMarkerSeen, true, "the reporter announces the end on stderr");
  assert.equal(events.partial, "");
  const basic = join(root, "test/basic.test.js");

  const adds = testOf(events, "adds");
  assert.deepEqual(
    { file: adds.file, fullTitle: adds.fullTitle, outcome: adds.outcome },
    { file: basic, fullTitle: "adds", outcome: "passed" },
  );

  const subtracts = testOf(events, "subtracts");
  assert.equal(subtracts.outcome, "failed");
  assert.equal(subtracts.err?.name, "AssertionError");
  assert.match(subtracts.err.message, /Expected values to be strictly/);
  assert.equal(subtracts.err.expected, "6");
  assert.equal(subtracts.err.actual, "5");
  assert.match(subtracts.err.stack, /basic\.test\.js:7/);

  assert.equal(testOf(events, "skipped one").outcome, "skipped");
  assert.equal(testOf(events, "todo one").outcome, "todo");

  const deepPasses = testOf(events, "deep passes");
  assert.deepEqual(
    {
      fullTitle: deepPasses.fullTitle,
      suitePath: deepPasses.suitePath,
      outcome: deepPasses.outcome,
      file: deepPasses.file,
    },
    {
      fullTitle: "outer inner deep passes",
      suitePath: ["outer", "inner"],
      outcome: "passed",
      file: basic,
    },
  );
  const deepFails = testOf(events, "deep fails");
  assert.equal(deepFails.outcome, "failed");
  assert.equal(deepFails.err?.message, "deep boom");
  assert.equal(deepFails.err.name, "Error");

  // The suites are not tests of their own.
  assert.equal(
    events.tests.some((x) => x.title === "outer" || x.title === "inner"),
    false,
  );
});

test("a title with hostile text arrives in the reader unchanged", (t) => {
  const { events, root } = runReporter(t);

  const hostile = testOf(events, hostileTitle);

  assert.equal(hostile.fullTitle, hostileTitle);
  assert.equal(hostile.outcome, "passed");
  assert.equal(hostile.file, join(root, "test/basic.test.js"));
});

test("a failing hook is one hook failure with its scope, and its test never ran", (t) => {
  const { events, root } = runReporter(t);

  const hooks = events.hooks.filter((h) => h.scope === "hooked");
  assert.equal(hooks.length, 1);
  const hook = hooks[0];
  assert.ok(hook);
  assert.equal(hook.type, "beforeEach");
  assert.deepEqual(hook.scopePath, ["hooked"]);
  assert.equal(hook.file, join(root, "test/hook.test.js"));
  assert.equal(hook.err.message, "hook boom");

  const never = testOf(events, "never runs");
  assert.equal(never.outcome, "");
  assert.equal(never.fullTitle, "hooked never runs");
});

test("a test file that does not load is a file failure with its error text", (t) => {
  const { events, root } = runReporter(t);

  const broken = events.files.filter(
    (f) => f.file === join(root, "test/broken.test.js"),
  );
  assert.equal(broken.length, 1);
  assert.match(broken[0]?.text ?? "", /SyntaxError/);
  assert.deepEqual(
    events.loadedFiles().map((f) => f.slice(root.length + 1)),
    ["test/basic.test.js", "test/hook.test.js", "test/broken.test.js"],
  );
});
