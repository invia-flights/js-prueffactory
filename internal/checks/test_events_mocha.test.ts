// Helper seam for Mocha (spec 23, ticket 05; R5, T14): the reporter
// js/mocha-reporter.js runs in the real Mocha, the development dependency of
// the repository, on a small project that the test writes, and the real
// reader (parseTestEvents) reads the event file it wrote. The tests of the
// reader that feed it lines by hand cover only what a reporter cannot write;
// a field that the reporter renames and the reader does not follow fails
// here, and not only in a Docker test.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { type Cleanup, tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import {
  mochaBin,
  mochaReporterSource,
  runNode,
  type Ran,
} from "./mocha.testutil.ts";
import { parseTestEvents, type SuiteEvents } from "./test_events.ts";
import { planMochaArgs } from "./tests_existing.ts";

// A title with a line break, a quote, a backtick, a backslash, a template
// placeholder, a bidirectional override and an escape sequence.
const hostileTitle = 'quote " tick ` back \\ ${x} ‮ rlo \u001b[31m\nsecond';

const files: Record<string, string> = {
  "package.json": `{ "name": "p", "private": true }\n`,
  "test/basic.test.js": `
const assert = require("node:assert/strict");

describe("math", () => {
  it("adds", () => {});
  it("subtracts", () => {
    assert.equal(5, 6);
  });
  it("is not written yet");
  describe("nested", () => {
    it("deep", () => {});
  });
});
it(${JSON.stringify(hostileTitle)}, () => {});
`,
  "test/retry.test.js": `
let tries = 0;
describe("flaky", function () {
  this.retries(2);
  it("passes on the second try", () => {
    if (++tries < 2) throw new Error("try " + tries);
  });
  it("never passes", () => {
    throw new Error("always");
  });
});
`,
  "test/hooks.test.js": `
describe("before breaks", () => {
  before(() => {
    throw new Error("before boom");
  });
  it("never runs one", () => {});
});
describe("afterEach breaks", () => {
  afterEach(() => {
    throw new Error("after boom");
  });
  it("runs once", () => {});
  it("never runs two", () => {});
});
`,
};

interface Written {
  events: SuiteEvents;
  root: string;
  ran: Ran;
  marker: string;
}

/**
 * runReporter runs Mocha the way the Check does: the project's own arguments,
 * then the reporter and --no-bail, in the project's folder.
 */
function runReporter(
  t: Cleanup,
  project: Record<string, string> = files,
  args: readonly string[] = ["test/*.test.js"],
): Written {
  const root = tempDir(t);
  writeFiles(root, project);
  const reporter = join(root, "mocha-reporter.js");
  writeFileSync(reporter, mochaReporterSource);
  const eventFile = join(root, "events.jsonl");
  const marker = "jspf-end-marker-for-this-test";
  const ran = runNode(root, [mochaBin, ...planMochaArgs(args, reporter).args], {
    JSPF_EVENTS: eventFile,
    JSPF_END_MARKER: marker,
  });
  return {
    events: parseTestEvents(readFileSync(eventFile)),
    root,
    ran,
    marker,
  };
}

// The project of `files` runs once for the whole file.
let main: Written | undefined;
function mainRun(): Written {
  return (main ??= runReporter({ after }));
}

function testOf(events: SuiteEvents, title: string) {
  const found = events.tests.filter((x) => x.title === title);
  assert.equal(found.length, 1, `one test titled ${JSON.stringify(title)}`);
  const rec = found[0];
  assert.ok(rec);
  return rec;
}

test("the reader reads the names, outcomes, errors and files that the Mocha reporter wrote", () => {
  const { events, root, ran, marker } = mainRun();

  // Tests of the project fail on purpose, so the exit code is not 0.
  assert.notEqual(ran.status, 0, ran.stderr);
  assert.equal(events.started, true);
  assert.equal(events.ended, true);
  assert.equal(
    ran.stderr.includes(marker),
    true,
    "the reporter announces the end",
  );
  assert.equal(events.partial, "");
  const basic = join(root, "test/basic.test.js");

  const adds = testOf(events, "adds");
  assert.deepEqual(
    {
      file: adds.file,
      fullTitle: adds.fullTitle,
      suitePath: adds.suitePath,
      outcome: adds.outcome,
    },
    {
      file: basic,
      fullTitle: "math adds",
      suitePath: ["math"],
      outcome: "passed",
    },
  );

  const subtracts = testOf(events, "subtracts");
  assert.equal(subtracts.outcome, "failed");
  assert.equal(subtracts.err?.name, "AssertionError");
  assert.match(subtracts.err.message, /Expected values to be strictly/);
  assert.equal(subtracts.err.expected, "6");
  assert.equal(subtracts.err.actual, "5");
  assert.match(subtracts.err.stack, /basic\.test\.js:7:12/);

  assert.equal(testOf(events, "is not written yet").outcome, "skipped");

  const deep = testOf(events, "deep");
  assert.deepEqual(
    {
      fullTitle: deep.fullTitle,
      suitePath: deep.suitePath,
      outcome: deep.outcome,
    },
    {
      fullTitle: "math nested deep",
      suitePath: ["math", "nested"],
      outcome: "passed",
    },
  );
});

test("a title with hostile text arrives in the reader unchanged", () => {
  const { events, root } = mainRun();

  const hostile = testOf(events, hostileTitle);

  assert.equal(hostile.fullTitle, hostileTitle);
  assert.equal(hostile.outcome, "passed");
  assert.equal(hostile.file, join(root, "test/basic.test.js"));
});

test("a retried test keeps the failed attempts and its final outcome", () => {
  const { events } = mainRun();

  const second = testOf(events, "passes on the second try");
  assert.equal(second.outcome, "passed");
  assert.equal(second.attempts.length, 1);
  assert.equal(second.attempts[0]?.outcome, "failed");
  assert.equal(second.attempts[0].error, "try 1");

  const never = testOf(events, "never passes");
  assert.equal(never.outcome, "failed");
  assert.equal(never.err?.message, "always");
  assert.equal(never.attempts.length, 2);
});

test("a failing before hook is one hook failure with its scope, and its test never ran", () => {
  const { events, root } = mainRun();

  const hooks = events.hooks.filter((h) => h.scope === "before breaks");
  assert.equal(hooks.length, 1);
  const hook = hooks[0];
  assert.ok(hook);
  assert.equal(hook.type, "before all");
  assert.deepEqual(hook.scopePath, ["before breaks"]);
  assert.equal(hook.file, join(root, "test/hooks.test.js"));
  assert.equal(hook.err.message, "before boom");

  const never = testOf(events, "never runs one");
  assert.equal(never.outcome, "");
  assert.equal(never.fullTitle, "before breaks never runs one");
});

test("a failing afterEach hook is one hook failure, after a test that passed", () => {
  const { events } = mainRun();

  const hooks = events.hooks.filter((h) => h.scope === "afterEach breaks");
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0]?.type, "after each");
  assert.equal(hooks[0].err.message, "after boom");
  assert.equal(testOf(events, "runs once").outcome, "passed");
  assert.equal(testOf(events, "never runs two").outcome, "");
});

test("the files the reporter saw are the files Mocha loaded, in Mocha's order", () => {
  const { events, root } = mainRun();

  assert.deepEqual(
    events.loadedFiles().map((f) => f.slice(root.length + 1)),
    ["test/basic.test.js", "test/hooks.test.js", "test/retry.test.js"],
  );
});

test("the reporter reads the bail setting of the project's config, which the run switches off", (t) => {
  const { events } = runReporter(t, {
    ...files,
    ".mocharc.json": `{ "bail": true }\n`,
  });

  assert.equal(events.projectBail, true);
  // --no-bail won: tests after the first failure ran.
  assert.equal(testOf(events, "deep").outcome, "passed");
});

test("a project that sets dry-run in its config has its tests run, and the config event says so", (t) => {
  const { events, ran } = runReporter(t, {
    "package.json": `{ "name": "p", "private": true }\n`,
    ".mocharc.json": `{ "dry-run": true }\n`,
    "test/dry.test.js": `
const assert = require("node:assert/strict");
it("fails when it runs", () => {
  assert.equal(1, 2);
});
it("passes when it runs", () => {});
`,
  });

  assert.notEqual(ran.status, 0, "the failing test ran, so Mocha exits 1");
  assert.equal(events.projectDryRun, true);
  assert.equal(testOf(events, "fails when it runs").outcome, "failed");
  assert.equal(testOf(events, "passes when it runs").outcome, "passed");
});

test("a project that does not set dry-run gets no dry-run setting in the config event", (t) => {
  const { events } = runReporter(t, {
    ...files,
    ".mocharc.json": `{ "bail": true }\n`,
  });

  assert.equal(events.projectDryRun, false);
  assert.equal(events.projectBail, true);
});

test("a test that a helper defines belongs to the test file that requires it, and one that a require file adds has no file", (t) => {
  const mochaDir = dirname(dirname(mochaBin));
  const { events, root } = runReporter(
    t,
    {
      "package.json": `{ "name": "p", "private": true }\n`,
      "helper.js": `
describe("shared", () => { it("from the helper", () => {}); });
it("top-level in the helper", () => {});
`,
      "test/a.test.js": `
require("../helper.js");
describe("a", () => { it("own", () => {}); });
`,
      // Mocha runs a root hook inside the run, and the test it adds to the
      // root suite was never loaded from a file.
      "added.js": `
const { Test } = require(${JSON.stringify(mochaDir)});
exports.mochaHooks = {
  beforeAll() {
    this.test.parent.addTest(new Test("added by a require file", () => {}));
  },
};
`,
    },
    ["--require", "./added.js", "test/*.test.js"],
  );

  const file = join(root, "test/a.test.js");
  assert.equal(testOf(events, "from the helper").file, file);
  assert.equal(testOf(events, "top-level in the helper").file, file);
  const added = testOf(events, "added by a require file");
  assert.equal(added.file, "");
  assert.equal(added.outcome, "passed");
  // The probe's list of files holds no empty name.
  assert.deepEqual(events.loadedFiles(), [file]);
});
