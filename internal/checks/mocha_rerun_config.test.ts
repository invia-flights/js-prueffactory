// Seam B for the re-run command of a Mocha test when a config file of the
// project sets a filter (spec 17, ticket 10; finding T8): the first run's
// config event says so, and the commands of tests.flaky and
// runtime.unhandled-rejections override the filter the way the one of
// tests.existing does. The real Mocha runs these commands in
// mocha_rerun_command.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Input } from "./input.ts";
import { runtimeUnhandledRejectionsID } from "./runtime_unhandled_rejections.ts";
import type { TestRecord } from "./test_events.ts";
import { nativeTestRerun } from "./test_report.ts";
import { passedAdd, passedSub, suiteInput } from "./test_report.testutil.ts";
import { testsFlakyID } from "./tests_flaky.ts";
import {
  failedAdd,
  flakyFindings,
  flakyInput,
  rejectedAdd,
  ruleOf,
  runCheck,
  stubRuns,
  suiteRunWith,
  threeRuns,
} from "./tests_flaky.testutil.ts";

const recordOf = (fullTitle: string): TestRecord => ({
  file: "test/add.test.js",
  title: fullTitle,
  fullTitle,
  suitePath: [],
  focused: false,
  outerTest: "",
  subtestsFailed: false,
  homonyms: 1,
  outerHomonyms: 1,
  outcome: "failed",
  durationMS: 0,
  err: null,
  attempts: [],
  neverRunReason: "",
  hookFinding: -1,
});

const configEvent = (grep: boolean, invert: boolean) =>
  `{"ev":"config","bail":false,"dryRun":false,"grep":${String(grep)},"invert":${String(invert)}}`;

// What a config file with grep and invert makes of the command.
const override = "--no-invert --grep add adds";

test("tests.flaky: the command of a flaky test overrides the filter that the first run's config event reports", async (t) => {
  const input = flakyInput(t);
  const ok = (i: Input) =>
    suiteRunWith(i, configEvent(true, true), passedAdd, passedSub);
  threeRuns(t, ok, (i) => suiteRunWith(i, failedAdd, passedSub), ok);

  const res = await runCheck(testsFlakyID, input);

  const fs = flakyFindings(res);
  assert.equal(fs.length, 1, JSON.stringify(res.findings));
  assert.equal(
    fs[0]?.reproduction.test?.native_command.join(" "),
    `npx mocha ${override} test/add.test.js`,
  );
});

test("tests.flaky: a first run without a config filter gets the command it got before", async (t) => {
  const input = flakyInput(t);
  const ok = (i: Input) =>
    suiteRunWith(i, configEvent(false, false), passedAdd, passedSub);
  threeRuns(t, ok, (i) => suiteRunWith(i, failedAdd, passedSub), ok);

  const res = await runCheck(testsFlakyID, input);

  assert.equal(
    flakyFindings(res)[0]?.reproduction.test?.native_command.join(" "),
    "npx mocha --fgrep add adds test/add.test.js",
  );
});

test("runtime.unhandled-rejections: the command of the test overrides the filter that the first run's config event reports", async (t) => {
  const input = flakyInput(t);
  stubRuns(t, (i, n) =>
    n === 1
      ? suiteRunWith(i, configEvent(true, true), passedAdd, passedSub)
      : suiteRunWith(i, rejectedAdd, passedSub),
  );

  const res = await runCheck(runtimeUnhandledRejectionsID, input);

  const f = (res.findings ?? []).find(
    (x) => ruleOf(x) === "unhandled-rejection",
  );
  assert.ok(f, JSON.stringify(res.findings));
  assert.equal(
    f.reproduction.test?.native_command.join(" "),
    `env NODE_OPTIONS=--unhandled-rejections=strict npx mocha ${override} test/add.test.js`,
  );
});

test("with a configured grep the title is a regular expression that matches the title only: characters with a meaning are escaped", (t) => {
  const input = suiteInput(t, { "test/add.test.js": "x" });
  const cmd = (title: string, config = { grep: true, invert: false }) =>
    nativeTestRerun(
      input,
      ["npx", "mocha"],
      "test/add.test.js",
      recordOf(title),
      config,
    ).command;

  assert.deepEqual(cmd("a (b) [c] d.e*"), [
    "npx",
    "mocha",
    "--grep",
    "a \\(b\\) \\[c\\] d\\.e\\*",
    "test/add.test.js",
  ]);
  // A title that starts with / would be read as /pattern/flags.
  assert.deepEqual(cmd("/x/i").slice(2, 4), ["--grep", "\\/x/i"]);
  // A line break ends the pattern in Mocha.
  assert.deepEqual(cmd("a\nb").slice(2, 4), ["--grep", "a\\nb"]);
  // A title that looks like an option stays one argument.
  assert.deepEqual(cmd("-x").slice(2, 3), ["--grep=-x"]);
  // Without a configured grep the command is the one it was.
  assert.deepEqual(cmd("a (b)", { grep: false, invert: false }).slice(2, 4), [
    "--fgrep",
    "a (b)",
  ]);
  assert.deepEqual(cmd("a", { grep: false, invert: true }).slice(2, 5), [
    "--no-invert",
    "--fgrep",
    "a",
  ]);
});
