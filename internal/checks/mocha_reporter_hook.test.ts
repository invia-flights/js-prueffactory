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

test("a hook title of many hook words and a line break is read in linear time", (t) => {
  // Each '" hook' used to start a scan to the line break that then failed at
  // the end of the title: a minute for this title. The bound is far above what
  // a loaded machine needs for the linear scan.
  const { event, ms } = hookFailEvent(t, '" hook'.repeat(200_000) + "\nx");

  assert.equal(event.ev, "hook_fail");
  assert.equal(event.hookType, " hook");
  assert.ok(ms < 15_000, `the title took ${String(ms)} ms`);
});
