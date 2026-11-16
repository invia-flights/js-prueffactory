// Helper seam for long test text (spec 15, ticket 19; finding T4): a test
// title of 9 MiB made one event line longer than the reader accepts, and every
// event after it was lost. Both reporters, js/node-test-reporter.js under
// plain Node and js/mocha-reporter.js in the real Mocha, cut a title and an
// error message to 16 KiB where they write the event. The real reader
// (parseTestEvents) reads the event file each of them wrote.
//
// The 16 KiB are 16384 UTF-16 code units, the unit of the reporters' MAX_TEXT
// and of String.prototype.slice; a cut never splits a surrogate pair, so it
// can be one unit shorter.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import {
  mochaBin,
  mochaReporterSource,
  runNode,
  type Ran,
} from "./mocha.testutil.ts";
import {
  maxEventLine,
  parseTestEvents,
  type SuiteEvents,
} from "./test_events.ts";
import { planMochaArgs } from "./tests_existing.ts";

const nodeTestReporterSource = readFileSync(
  new URL("js/node-test-reporter.js", import.meta.url),
);

const cut = 16384;

/** One of the tests of a project of this file, as the project's code writes it. */
interface Body {
  /** The source of the title, an expression of the test file. */
  title: string;
  /** The source of the test's body. */
  body: string;
}

const emoji = "\u{1F600}";

// The tests of the project, in the order they run. The first has a title of
// 9 MiB; two tests after it show that the later events arrive. The next two
// have titles that differ only after 16 KiB. One test fails with a message of
// 1 MiB and one with an assertion diff of two strings of 1 MiB.
const tests: Body[] = [
  { title: `"A".repeat(9 * 1024 * 1024)`, body: "" },
  { title: `"after one"`, body: "" },
  { title: `"after two"`, body: "" },
  { title: `"B".repeat(20000) + "x"`, body: "" },
  { title: `"B".repeat(20000) + "y"`, body: `throw new Error("second");` },
  // One unit before the cut is a pair that starts at unit 16383.
  { title: `"C" + "${emoji}".repeat(10000)`, body: "" },
  {
    title: `"huge message"`,
    body: `throw new Error("M".repeat(1024 * 1024));`,
  },
  {
    title: `"huge diff"`,
    body: `require("node:assert/strict").equal("L".repeat(1024 * 1024), "R".repeat(1024 * 1024));`,
  },
];

interface Written {
  events: SuiteEvents;
  root: string;
  ran: Ran;
  /** The longest line of the event file, in bytes. */
  longestLine: number;
}

function longestLineOf(file: string): number {
  return Math.max(
    ...readFileSync(file)
      .toString("latin1")
      .split("\n")
      .map((l) => l.length),
  );
}

function written(root: string, ran: Ran, eventFile: string): Written {
  return {
    events: parseTestEvents(readFileSync(eventFile)),
    root: realpathSync(root),
    ran,
    longestLine: longestLineOf(eventFile),
  };
}

function runNodeTest(): Written {
  const root = tempDir({ after });
  const source = tests
    .map((x) => `test(${x.title}, () => { ${x.body} });`)
    .join("\n");
  writeFiles(root, {
    "package.json": `{ "name": "p", "private": true }\n`,
    "test/long.test.js": `const { test } = require("node:test");\n${source}\n`,
  });
  const reporter = join(root, "node-test-reporter.js");
  writeFileSync(reporter, nodeTestReporterSource);
  const eventFile = join(root, "events.jsonl");
  const ran = runNode(
    root,
    [
      "--test",
      `--test-reporter=${reporter}`,
      "--test-reporter-destination=stdout",
      "test/long.test.js",
    ],
    { JSPF_EVENTS: eventFile },
  );
  return written(root, ran, eventFile);
}

function runMocha(): Written {
  const root = tempDir({ after });
  const source = tests
    .map((x) => `it(${x.title}, () => { ${x.body} });`)
    .join("\n");
  writeFiles(root, {
    "package.json": `{ "name": "p", "private": true }\n`,
    "test/long.test.js": `${source}\n`,
  });
  const reporter = join(root, "mocha-reporter.js");
  writeFileSync(reporter, mochaReporterSource);
  const eventFile = join(root, "events.jsonl");
  const ran = runNode(
    root,
    [mochaBin, ...planMochaArgs(["test/*.test.js"], reporter).args],
    { JSPF_EVENTS: eventFile },
  );
  return written(root, ran, eventFile);
}

const runners: { name: string; run: () => Written }[] = [
  { name: "node:test", run: runNodeTest },
  { name: "Mocha", run: runMocha },
];

for (const runner of runners) {
  describe(`the ${runner.name} reporter`, () => {
    let memo: Written | undefined;
    const w = (): Written => (memo ??= runner.run());

    test("a test title of 9 MiB is cut to 16 KiB and every later test still arrives", () => {
      const { events, ran, longestLine } = w();

      // Two of the tests fail on purpose.
      assert.notEqual(ran.status, 0, ran.stderr.slice(0, 2000));
      assert.equal(events.ended, true);
      assert.equal(events.tests.length, tests.length);
      const huge = events.tests[0];
      assert.ok(huge);
      assert.equal(huge.title, "A".repeat(cut));
      assert.equal(huge.fullTitle, "A".repeat(cut));
      assert.equal(huge.outcome, "passed");
      for (const title of ["after one", "after two"]) {
        const later = events.tests.filter((x) => x.title === title);
        assert.equal(later.length, 1, title);
        assert.equal(later[0]?.outcome, "passed", title);
      }
      // Below the 1 MiB that the reader accepts for one line, so it skipped
      // none and read the whole file.
      assert.ok(
        longestLine < maxEventLine,
        `longest line: ${String(longestLine)}`,
      );
      assert.equal(events.skippedLines, 0);
      assert.equal(events.unreadBytes, 0);
      assert.equal(events.incomplete, false);
    });

    test("a title is cut at a character boundary, not inside a surrogate pair", () => {
      const { events } = w();

      const t = events.tests.find((x) => x.title.startsWith("C"));
      assert.ok(t);
      // "C" and 8191 emoji are 16383 units; a 16384th would be half an emoji.
      assert.equal(t.title, "C" + emoji.repeat(8191));
      assert.equal(t.title.includes("�"), false);
      assert.equal(t.fullTitle, t.title);
      assert.equal(t.outcome, "passed");
    });

    test("an error message of 1 MiB is cut to 16 KiB", () => {
      const { events } = w();

      const t = events.tests.find((x) => x.title === "huge message");
      assert.ok(t);
      assert.equal(t.outcome, "failed");
      assert.equal(t.err?.message, "M".repeat(cut));
    });

    test("an assertion diff of 1 MiB is cut to 16 KiB in every field", () => {
      const { events } = w();

      const t = events.tests.find((x) => x.title === "huge diff");
      assert.ok(t);
      assert.equal(t.outcome, "failed");
      assert.equal(t.err?.name, "AssertionError");
      assert.ok(t.err.message.length <= cut, String(t.err.message.length));
      assert.equal(t.err.expected, "R".repeat(cut));
      assert.equal(t.err.actual, "L".repeat(cut));
      assert.ok(t.err.stack.length <= cut);
    });

    // Two titles that differ only after 16 KiB are the same title in the
    // event file. They stay two tests: every found event is a test of its own,
    // and a result belongs to the first announced test of that file and title
    // that has no result yet, which is the order the tests ran in (Mocha
    // numbers its tests as well). The repeat runs tell them apart by their
    // ordinal among the tests of one file and title (tests_repeat.ts).
    test("two titles that differ only after 16 KiB give two tests, each with its own result", () => {
      const { events } = w();

      const same = events.tests.filter((x) => x.title === "B".repeat(cut));
      assert.equal(same.length, 2);
      assert.deepEqual(
        same.map((x) => x.outcome),
        ["passed", "failed"],
      );
      assert.equal(same[1]?.err?.message, "second");
    });
  });
}
