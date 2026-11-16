// The Mocha reporter runs inside the project's test process and reads titles
// that the project chose. This test drives it with a stand-in for Mocha's
// runner, because a title of 60,000 hook words is not one to hand to a real
// Mocha. What the reporter writes for a real run is read back in
// test_events_mocha.test.ts, with the pinned Mocha of the repository; the
// Docker tests run it in the other Mocha majors.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { tempDir } from "./checks.testutil.ts";

// The helper is a CommonJS script that the Check copies into a folder of its
// own, outside this package's "type": "module".
const reporterSource = readFileSync(
  new URL("js/mocha-reporter.js", import.meta.url),
);

/**
 * hookTypes emits one failed hook for each title in one child process and
 * returns the hookType of each event, in order.
 */
function hookTypes(t: TestContext, titles: string[]): string[] {
  const dir = tempDir(t);
  const events = join(dir, "events.jsonl");
  const driver = join(dir, "driver.js");
  const reporter = join(dir, "mocha-reporter.js");
  writeFileSync(reporter, reporterSource);
  writeFileSync(
    driver,
    `
const { EventEmitter } = require('events');
const Reporter = require(${JSON.stringify(reporter)});
const runner = new EventEmitter();
runner.suite = { tests: [], suites: [] };
new Reporter(runner);
for (const title of JSON.parse(require('fs').readFileSync(process.env.HOOK_TITLES_FILE, 'utf8'))) {
  runner.emit('fail', { type: 'hook', title, parent: { root: true } }, new Error('boom'));
}
`,
  );
  const titlesFile = join(dir, "titles.json");
  writeFileSync(titlesFile, JSON.stringify(titles));
  execFileSync(process.execPath, [driver], {
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "",
      JSPF_EVENTS: events,
      HOOK_TITLES_FILE: titlesFile,
    },
  });
  return readFileSync(events, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => (JSON.parse(l) as { hookType: string }).hookType);
}

/** hookFailEvent emits one failed hook with this title and returns its event. */
function hookFailEvent(
  t: TestContext,
  title: string,
): { event: Record<string, unknown>; ms: number } {
  const dir = tempDir(t);
  const events = join(dir, "events.jsonl");
  const driver = join(dir, "driver.js");
  const reporter = join(dir, "mocha-reporter.js");
  writeFileSync(reporter, reporterSource);
  writeFileSync(
    driver,
    `
const { EventEmitter } = require('events');
const Reporter = require(${JSON.stringify(reporter)});
const runner = new EventEmitter();
runner.suite = { tests: [], suites: [] };
new Reporter(runner);
const hook = { type: 'hook', title: require('fs').readFileSync(process.env.HOOK_TITLE_FILE, 'utf8'), parent: { root: true } };
runner.emit('fail', hook, new Error('boom'));
`,
  );
  const titleFile = join(dir, "title.txt");
  writeFileSync(titleFile, title);
  const started = performance.now();
  execFileSync(process.execPath, [driver], {
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "",
      JSPF_EVENTS: events,
      HOOK_TITLE_FILE: titleFile,
    },
  });
  const ms = performance.now() - started;
  const line = readFileSync(events, "utf8").trim().split("\n")[0] ?? "";
  return { event: JSON.parse(line) as Record<string, unknown>, ms };
}

test("the type of a hook is its title without the leading quote and without what follows the first hook word of its last line", (t) => {
  assert.deepEqual(
    hookTypes(t, [
      '"before each" hook: a test',
      '"after all" hook',
      '"before all" hook: x" hook: y',
      "plain title",
      '"',
      "",
      '" hook',
      '""" hook" hook',
    ]),
    [
      "before each",
      "after all",
      // the first one
      "before all",
      "plain title",
      "",
      "",
      " hook",
      '"',
    ],
  );
});

test('a title with a line break after its last hook word keeps everything but the leading quote, as the pattern /^"|" hook.*$/ did', (t) => {
  // `.` does not match a line terminator and `$` is the end of the title, so
  // a hook word that a line terminator follows is not cut.
  const titles = [
    '"before each" hook: a\nb',
    '"before each" hook: a\rb',
    '"before each" hook: a\u2028b',
    '"before each" hook: a\u2029b',
    '"before each" hook: a\r\nb',
    '"before each" hook: a\n',
    '"before each" hook\n',
  ];
  assert.deepEqual(
    hookTypes(t, titles),
    titles.map((title) => title.slice(1)),
  );
});

test("a line break before a hook word does not protect it, and the first hook word with no line break after it is the cut", (t) => {
  assert.deepEqual(
    hookTypes(t, [
      'a\n" hook: b',
      '"x" hook y\n" hook z',
      '"x" hook y\n" hook z\n" hook w',
      '"x" hook y\n" hook z\n w',
      'a\u2028" hook\n" hook',
    ]),
    [
      "a\n",
      'x" hook y\n',
      'x" hook y\n" hook z\n',
      'x" hook y\n" hook z\n w',
      'a\u2028" hook\n',
    ],
  );
});

test('hookTypeOf gives what the pattern /^"|" hook.*$/g gave, on every short title built from its parts', (t) => {
  const parts = [
    '"',
    '" hook',
    " hook",
    " ",
    "a",
    "\n",
    "\r",
    "\u2028",
    "\u2029",
  ];
  const titles: string[] = [""];
  let layer: string[] = [""];
  for (let length = 1; length <= 4; length++) {
    layer = layer.flatMap((prefix) => parts.map((p) => prefix + p));
    titles.push(...layer);
  }
  // The pattern is the oracle, and it is only run on titles of a few characters.
  const old = (title: string): string => title.replace(/^"|" hook.*$/g, "");

  const got = hookTypes(t, titles);

  assert.equal(got.length, titles.length);
  for (const [i, title] of titles.entries()) {
    assert.equal(got[i], old(title), JSON.stringify(title));
  }
});

test("a hook title of many hook words and a line break is read in linear time, and a line break keeps it whole", (t) => {
  // Each '" hook' used to start a scan to the line break that then failed at
  // the end of the title: a minute for this title. The bound is far above what
  // a loaded machine needs for the linear scan.
  const title = '" hook'.repeat(200_000) + "\nx";
  const { event, ms } = hookFailEvent(t, title);

  assert.equal(event.ev, "hook_fail");
  // Whole, but for the cut of every text of an event to 16 KiB.
  assert.equal(event.hookType, title.slice(1, 1 + 16384));
  assert.ok(ms < 15_000, `the title took ${String(ms)} ms`);
});

test("a hook title of many hook words and no line break is cut at the first one in linear time", (t) => {
  const { event, ms } = hookFailEvent(t, '" hook'.repeat(200_000));

  assert.equal(event.hookType, " hook");
  assert.ok(ms < 15_000, `the title took ${String(ms)} ms`);
});
