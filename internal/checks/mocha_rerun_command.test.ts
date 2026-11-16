// Helper seam for the re-run command of a Mocha test (spec 17, ticket 10;
// finding T8, the Mocha part): the reporter and the command that the tool
// builds for a failing test run in the real Mocha, the development dependency
// of the repository, on a small project that the test writes. The command is
// what a coding agent runs to check its fix, so it has to run exactly that
// test, fail while the test fails and pass when the test is fixed. Mocha
// refuses a --grep next to the --fgrep of the command and a configured
// --invert would turn the command's filter around, which only the real Mocha
// shows.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { mochaBin, mochaReporterSource, runNode } from "./mocha.testutil.ts";
import { parseTestEvents } from "./test_events.ts";
import { suiteResults } from "./test_report.ts";
import { nativeBase, planMochaArgs } from "./tests_existing.ts";
import { suiteInput } from "./test_report.testutil.ts";

const failing = `
describe("unit", () => {
  it("adds", () => {});
  it("subtracts", () => {
    throw new Error("subtracts is broken");
  });
});
describe("integration", () => {
  it("talks", () => {
    throw new Error("integration is broken");
  });
});
`;

/** fix is the same project with the broken test fixed. */
const fix = (source: string): string =>
  source.replace(`throw new Error("subtracts is broken");`, `// fixed`);

// The same tests under a title full of regular expression characters.
const oddTitled = failing.replace(
  `describe("unit"`,
  `describe("unit (v2) [x] a.b+"`,
);

/**
 * rerunCommand runs the project once the way tests.existing does and returns
 * the root folder and the command of its failing test titled "unit
 * subtracts", without the leading `npx mocha` (see run).
 */
function rerunCommand(
  t: TestContext,
  script: string,
  config: string | null,
  source = failing,
  title = "unit subtracts",
): { root: string; args: string[] } {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ scripts: { test: script } }),
    "test/a.test.js": source,
  };
  if (config !== null) {
    files[".mocharc.json"] = config;
  }
  const input = suiteInput(t, files);
  const root = input.snapshotDir;
  const tc = input.suite();
  assert.ok(tc);

  const reporter = join(root, "mocha-reporter.js");
  writeFileSync(reporter, mochaReporterSource);
  const eventFile = join(root, "events.jsonl");
  const plan = planMochaArgs(tc.args, reporter);
  runNode(root, [mochaBin, ...plan.args], {
    JSPF_EVENTS: eventFile,
    JSPF_END_MARKER: "jspf-end-marker-for-this-test",
  });
  // The container's folder is /work; the reporter wrote the host's folder.
  const written = readFileSync(eventFile, "utf8")
    .split(realpathSync(root))
    .join("/work");
  const events = parseTestEvents(Buffer.from(written));
  const r = suiteResults(input, events, nativeBase(tc, plan));
  const f = r.findings.find((x) => x.reproduction.test?.full_title === title);
  assert.ok(f, JSON.stringify(r.findings.map((x) => x.title)));
  const cmd = f.reproduction.test?.native_command ?? [];
  assert.deepEqual(cmd.slice(0, 2), ["npx", "mocha"]);
  return { root, args: cmd.slice(2) };
}

/** run starts the command with the repository's Mocha, as `npx mocha` would. */
function run(root: string, args: readonly string[]) {
  return runNode(root, [mochaBin, ...args]);
}

function assertRunsOnlyTheTest(
  root: string,
  args: readonly string[],
  source = failing,
): void {
  const before = run(root, args);
  assert.equal(before.status, 1, before.stdout + before.stderr);
  assert.match(before.stdout, /0 passing/);
  assert.match(before.stdout, /1 failing/);
  assert.match(before.stdout, /subtracts is broken/);
  assert.doesNotMatch(before.stdout, /integration is broken/);

  writeFileSync(join(root, "test/a.test.js"), fix(source));
  const after = run(root, args);
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /1 passing/);
  assert.doesNotMatch(after.stdout, /failing/);
}

for (const filter of [
  "--grep unit",
  "--grep=unit",
  "-g unit",
  "--fgrep unit",
  "-f unit",
  // Everything but the integration test: the command must not inherit it.
  "--invert --grep integration",
  "-i -g integration",
]) {
  test(`a test script with ${filter}: the command of a failing test runs exactly that test, fails, and passes once the test is fixed`, (t) => {
    const { root, args } = rerunCommand(
      t,
      `mocha --timeout 5000 ${filter}`,
      null,
    );
    assert.deepEqual(args.slice(0, 4), [
      "--timeout",
      "5000",
      "--fgrep",
      "unit subtracts",
    ]);
    assert.equal(args.length, 5, JSON.stringify(args));
    assertRunsOnlyTheTest(root, args);
  });
}

for (const [name, config, filter] of [
  ["grep", `{ "grep": "unit" }`, ["--grep", "unit subtracts"]],
  ["fgrep", `{ "fgrep": "unit" }`, ["--fgrep", "unit subtracts"]],
  [
    "grep and invert",
    `{ "grep": "integration", "invert": true }`,
    ["--no-invert", "--grep", "unit subtracts"],
  ],
  [
    "fgrep and invert",
    `{ "fgrep": "integration", "invert": true }`,
    ["--no-invert", "--fgrep", "unit subtracts"],
  ],
] as const) {
  test(`a Mocha config file that sets ${name}: the command of a failing test overrides it, runs exactly that test, fails, and passes once the test is fixed`, (t) => {
    const { root, args } = rerunCommand(t, "mocha", config);
    assert.deepEqual(args.slice(0, -1), filter);
    assertRunsOnlyTheTest(root, args);
  });
}

for (const [name, config] of [
  ["dry-run", `{ "dry-run": true }`],
  ["dry-run and a grep", `{ "dry-run": true, "grep": "unit" }`],
] as const) {
  test(`a Mocha config file that sets ${name}: the command of a failing test switches it off, so that it runs the test, fails, and passes once the test is fixed`, (t) => {
    const { root, args } = rerunCommand(t, "mocha", config);
    assert.ok(args.includes("--no-dry-run"), JSON.stringify(args));
    assertRunsOnlyTheTest(root, args);
  });
}

test("a project without a dry-run in its config gets no --no-dry-run in the command", (t) => {
  const { args } = rerunCommand(t, "mocha", `{ "timeout": 4000 }`);
  assert.ok(!args.includes("--no-dry-run"), JSON.stringify(args));
});

test("a Mocha config file that sets grep: a title with regular expression characters is matched literally", (t) => {
  const { root, args } = rerunCommand(
    t,
    "mocha",
    `{ "grep": "unit" }`,
    oddTitled,
    "unit (v2) [x] a.b+ subtracts",
  );
  assert.equal(args[0], "--grep");
  assertRunsOnlyTheTest(root, args, oddTitled);
});

test("a Mocha config file that sets a filter, and a test script that sets one too: the command overrides both", (t) => {
  const { root, args } = rerunCommand(
    t,
    // The command line's filter beats the config's in the first run.
    "mocha -g subtracts",
    `{ "grep": "integration" }`,
  );
  assertRunsOnlyTheTest(root, args);
});

test("a project without a filter of its own gets a command with the tool's filter only", (t) => {
  const { root, args } = rerunCommand(
    t,
    "mocha --timeout 5000",
    `{ "timeout": 4000 }`,
  );
  assert.deepEqual(args.slice(0, 2), ["--timeout", "5000"]);
  assert.deepEqual(args.slice(2, 4), ["--fgrep", "unit subtracts"]);
  assert.equal(args.length, 5, JSON.stringify(args));
  assertRunsOnlyTheTest(root, args);
});
