// The Mocha reporter runs inside the project's test process and reads titles
// that the project chose. These tests drive it with a stand-in for Mocha's
// runner, so they need neither Mocha nor Docker; the Docker tests run it in a
// real Mocha. The reporter's own tests with a pinned Mocha are ticket 05 of
// spec 23.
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
const hook = { type: 'hook', title: process.env.HOOK_TITLE, parent: { root: true } };
runner.emit('fail', hook, new Error('boom'));
`,
  );
  const started = performance.now();
  execFileSync(process.execPath, [driver], {
    env: {
      PATH: process.env.PATH ?? "",
      JSPF_EVENTS: events,
      HOOK_TITLE: title,
    },
  });
  const ms = performance.now() - started;
  const line = readFileSync(events, "utf8").trim().split("\n")[0] ?? "";
  return { event: JSON.parse(line) as Record<string, unknown>, ms };
}

test('the type of a failed hook is the title without its quotes and the word "hook"', (t) => {
  const { event } = hookFailEvent(t, '"before each" hook: setup for "adds"');

  assert.equal(event.ev, "hook_fail");
  assert.equal(event.hookType, "before each");
});

test("a hook title of many hook words and a line break is read in linear time", (t) => {
  // Each '" hook' used to start a scan to the line break that then failed at
  // the end of the title: seconds for this title.
  const { event, ms } = hookFailEvent(t, '" hook'.repeat(60_000) + "\nx");

  assert.equal(event.ev, "hook_fail");
  assert.ok(ms < 2000, `the title took ${String(ms)} ms`);
});
