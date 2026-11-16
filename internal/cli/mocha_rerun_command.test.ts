import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { full } from "./suites.testutil.ts";

// Seam A with the stand-in docker (spec 17, ticket 10; finding T8, the Mocha
// part): `native_command` of a failing Mocha test is what a coding agent runs
// to check its fix. Mocha refuses --grep next to the --fgrep that the command
// adds, so the project's own filter is left out of it. The helper seam
// (mocha_rerun_command.toolset.test.ts) runs the commands with the real Mocha.

const testFile = "/work/test/add.test.js";
const fullTitle = "add adds negative numbers";

const events = [
  {
    ev: "found",
    id: 1,
    file: testFile,
    title: "adds two numbers",
    fullTitle: "add adds two numbers",
    suitePath: ["add"],
    focused: false,
  },
  {
    ev: "result",
    id: 1,
    outcome: "passed",
    duration: 1,
    err: null,
    file: testFile,
    title: "adds two numbers",
    fullTitle: "add adds two numbers",
    suitePath: ["add"],
  },
  {
    ev: "found",
    id: 2,
    file: testFile,
    title: "adds negative numbers",
    fullTitle,
    suitePath: ["add"],
    focused: false,
  },
  {
    ev: "result",
    id: 2,
    outcome: "failed",
    duration: 1,
    err: {
      name: "AssertionError",
      message: "Expected values to be strictly equal",
      stack: `AssertionError: Expected values to be strictly equal\n    at Context.<anonymous> (${testFile}:12:12)`,
    },
    file: testFile,
    title: "adds negative numbers",
    fullTitle,
    suitePath: ["add"],
  },
  { ev: "end" },
];

/** answers are the container answers of a run whose reporter wrote the events. */
function answers(config: object | null): readonly ContainerAnswer[] {
  const lines = (config === null ? events : [config, ...events])
    .map((e) => JSON.stringify(e) + "\n")
    .join("");
  return [
    {
      match: { cmd: "cat /work/node_modules/mocha/package.json" },
      stdout: '{"version":"11.7.0"}',
    },
    {
      match: { name: "events-c-0002" },
      files: { "/jspf-out/events.jsonl": lines },
    },
    { match: { cmd: "mocha.js --reporter" }, exit: 1 },
  ];
}

/**
 * nativeCommandOf runs tests.existing on the failing-test project with the
 * given test script and returns the command of its one failing test. config
 * is the config event of the reporter, or null for a run without one.
 */
async function nativeCommandOf(
  t: TestContext,
  script: string,
  config: object | null = null,
): Promise<string[]> {
  const original = copyProject(t, "failing-test");
  const manifest = join(original, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    scripts: Record<string, string>;
  };
  pkg.scripts.test = script;
  writeFileSync(manifest, JSON.stringify(pkg, null, 2));
  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    { containers: answers(config) },
  );
  const s = full(r);
  const failing = s.findings.filter((x) => x.gate);
  assert.equal(failing.length, 1, r.stderr);
  const rerun = failing[0]?.reproduction.test;
  assert.ok(rerun, "the Finding has a test to run again");
  assert.equal(rerun.full_title, fullTitle);
  return rerun.native_command;
}

/** the tool's own filter and the file, which every command ends with */
const own = ["--fgrep", fullTitle, "test/add.test.js"];

test("a test script with --grep: the command of the failing test has the tool's filter only", async (t) => {
  const cmd = await nativeCommandOf(t, "mocha --grep unit");
  assert.deepEqual(cmd, ["npx", "mocha", ...own]);
});

for (const filter of [
  ["--grep", "x"],
  ["--grep=x"],
  ["-g", "x"],
  ["--fgrep", "x"],
  ["--fgrep=x"],
  ["-f", "x"],
  ["--invert"],
  ["-i"],
]) {
  test(`a test script with ${filter.join(" ")}: the command drops it and keeps the other arguments in their order`, async (t) => {
    const script = ["mocha", "--timeout", "5000", ...filter, "--slow", "100"];
    const cmd = await nativeCommandOf(t, script.join(" "));
    assert.deepEqual(cmd, [
      "npx",
      "mocha",
      "--timeout",
      "5000",
      "--slow",
      "100",
      ...own,
    ]);
  });
}

test("a test script with several filters drops every one of them", async (t) => {
  const cmd = await nativeCommandOf(
    t,
    "mocha --grep a -g b --fgrep c --invert --timeout 5000",
  );
  assert.deepEqual(cmd, ["npx", "mocha", "--timeout", "5000", ...own]);
});

test("a test script without a filter of its own gets the command it got before", async (t) => {
  const cmd = await nativeCommandOf(t, "mocha --timeout 5000 --slow 100");
  assert.deepEqual(cmd, [
    "npx",
    "mocha",
    "--timeout",
    "5000",
    "--slow",
    "100",
    ...own,
  ]);
  assert.deepEqual(await nativeCommandOf(t, "mocha"), ["npx", "mocha", ...own]);
});

test("a config file that sets a filter, which the reporter's config event reports: the command overrides it, after the project's other arguments", async (t) => {
  const cmd = await nativeCommandOf(t, "mocha --timeout 5000 --grep unit", {
    ev: "config",
    bail: false,
    dryRun: false,
    grep: true,
    invert: true,
  });
  assert.deepEqual(cmd, [
    "npx",
    "mocha",
    "--timeout",
    "5000",
    "--no-invert",
    "--grep",
    fullTitle,
    "test/add.test.js",
  ]);
});

test("a config event without a filter leaves the command as it is", async (t) => {
  const cmd = await nativeCommandOf(t, "mocha --timeout 5000", {
    ev: "config",
    bail: false,
    dryRun: false,
    grep: false,
    invert: false,
  });
  assert.deepEqual(cmd, ["npx", "mocha", "--timeout", "5000", ...own]);
});
