// Seam A with the stand-in docker (spec 17, ticket 12; finding T13): tests.smells
// judges a focused test by the Suite that loads its file. A focused node:test
// test hides other tests only when the Suite's command has --test-only, so
// without the flag it is the warning focused-test-without-effect and no Gate.
// A focused Mocha test always hides the others and stays a Gate. The ESLint run
// is the stand-in's answer: what ESLint finds in a file is the toolset test
// group's business (tests_smells.toolset.test.ts).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { findingsOf, full, type Finding } from "./suites.testutil.ts";

const smells = "tests.smells";

/** hit is one message of the ESLint run: a focused test at line 3. */
interface Hit {
  path: string;
  rule: string;
}

/**
 * eslintAnswers is what the combined ESLint run says: the Mocha rule found a
 * focused test at line 3 of each file.
 */
function eslintAnswer(hits: Hit[]): ContainerAnswer {
  return {
    match: { cmd: "/jspf/eslint-run.js" },
    stdout: JSON.stringify({
      version: "10.14.0",
      exit_code: 1,
      command: ["eslint"],
      config: {},
      groups: {
        [smells]: ["jspf/no-focused-node-test", "mocha/no-exclusive-tests"],
      },
      results: hits.map((h) => ({
        path: h.path,
        messages: [
          {
            rule_id: h.rule,
            message: "Unexpected exclusive mocha test.",
            line: 3,
            column: 6,
            end_line: 3,
            end_column: 10,
            fatal: false,
          },
        ],
      })),
      dropped_messages: 0,
      measures: [],
      measures_dropped: 0,
      measures_unreadable: 0,
    }),
  };
}

const focusedFile =
  "import { test } from 'node:test';\n\ntest.only('focused', () => {});\n";

/** nodeProject is the node-test project with the test script and a focused test file. */
function nodeProject(t: TestContext, script: string): string {
  const original = copyProject(t, "node-test");
  const manifest = join(original, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    scripts: Record<string, string>;
  };
  pkg.scripts.test = script;
  writeFileSync(manifest, JSON.stringify(pkg, null, 2) + "\n");
  writeFileSync(join(original, "test", "focused.test.mjs"), focusedFile);
  return original;
}

async function smellsRun(
  t: TestContext,
  original: string,
  containers: ContainerAnswer[],
): Promise<{ r: StandInRun; found: Finding[] }> {
  const r = await standInRun(t, ["test", original, "--only", smells], {
    containers,
  });
  assert.deepEqual(check(r.reportDir), []);
  return { r, found: findingsOf(full(r), smells) };
}

function summary(found: Finding[]): [string, string, boolean][] {
  return found.map((f) => [
    f.rule_id ?? "",
    f.locations[0]?.path ?? "",
    f.gate,
  ]);
}

test("a focused test in a node:test file that runs without --test-only is a warning and the Run does not fail", async (t) => {
  const original = nodeProject(t, "node --test");

  const { r, found } = await smellsRun(t, original, [
    eslintAnswer([
      { path: "test/focused.test.mjs", rule: "mocha/no-exclusive-tests" },
    ]),
  ]);

  assert.deepEqual(summary(found), [
    ["focused-test-without-effect", "test/focused.test.mjs", false],
  ]);
  const [warning] = found;
  assert.ok(warning);
  assert.equal(warning.severity, "warning");
  assert.match(warning.message, /--test-only/);
  assert.equal(r.code, 0, `the exit code does not come from it\n${r.stderr}`);
});

test("a focused test in a node:test file that runs with --test-only is a Gate", async (t) => {
  const original = nodeProject(t, "node --test --test-only");

  const { r, found } = await smellsRun(t, original, [
    eslintAnswer([
      { path: "test/focused.test.mjs", rule: "mocha/no-exclusive-tests" },
    ]),
  ]);

  assert.deepEqual(summary(found), [
    ["mocha/no-exclusive-tests", "test/focused.test.mjs", true],
  ]);
  assert.equal(r.code, 1);
});

test("a hit of the node:test rule is judged like a hit of the Mocha rule, and both at one place are one Finding", async (t) => {
  const withoutFlag = nodeProject(t, "node --test");
  const withFlag = nodeProject(t, "node --test --test-only");
  const both = [
    { path: "test/focused.test.mjs", rule: "jspf/no-focused-node-test" },
    { path: "test/focused.test.mjs", rule: "mocha/no-exclusive-tests" },
  ];

  const warned = await smellsRun(t, withoutFlag, [eslintAnswer(both)]);
  const gated = await smellsRun(t, withFlag, [eslintAnswer(both)]);

  assert.deepEqual(summary(warned.found), [
    ["focused-test-without-effect", "test/focused.test.mjs", false],
  ]);
  assert.deepEqual(summary(gated.found), [
    ["mocha/no-exclusive-tests", "test/focused.test.mjs", true],
  ]);
  assert.match(
    gated.found[0]?.message ?? "",
    /Unexpected focused node:test test\./,
  );
});

test("a focused test in a Mocha Suite stays a Gate", async (t) => {
  const original = copyProject(t, "committed-only");

  const { r, found } = await smellsRun(t, original, [
    {
      match: { cmd: "mocha-probe.js" },
      stdout:
        '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n',
    },
    eslintAnswer([
      { path: "test/add.test.js", rule: "mocha/no-exclusive-tests" },
    ]),
  ]);

  assert.deepEqual(summary(found), [
    ["mocha/no-exclusive-tests", "test/add.test.js", true],
  ]);
  assert.equal(r.code, 1);
});

test("a package with a Mocha Suite and a node:test Suite judges each file by the Suite that loads it", async (t) => {
  const original = copyProject(t, "committed-only");
  const manifest = join(original, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    scripts: Record<string, string>;
  };
  pkg.scripts.test = "mocha test/mocha && node --test test/node/*.test.mjs";
  writeFileSync(manifest, JSON.stringify(pkg, null, 2) + "\n");
  mkdirSync(join(original, "test", "mocha"), { recursive: true });
  mkdirSync(join(original, "test", "node"), { recursive: true });
  writeFileSync(
    join(original, "test", "mocha", "a.test.js"),
    "describe('a', () => {\n  it.only('focused', () => {});\n});\n",
  );
  writeFileSync(join(original, "test", "node", "b.test.mjs"), focusedFile);

  const { r, found } = await smellsRun(t, original, [
    {
      match: { cmd: "mocha-probe.js" },
      stdout:
        '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/mocha/a.test.js"],"file":[],"require":[],"import":[]}\n',
    },
    eslintAnswer([
      { path: "test/mocha/a.test.js", rule: "mocha/no-exclusive-tests" },
      { path: "test/node/b.test.mjs", rule: "mocha/no-exclusive-tests" },
    ]),
  ]);

  assert.deepEqual(summary(found), [
    ["mocha/no-exclusive-tests", "test/mocha/a.test.js", true],
    ["focused-test-without-effect", "test/node/b.test.mjs", false],
  ]);
  assert.equal(r.code, 1, "the Mocha file's Gate fails the Run");
});

test("a focused test in a file that no Suite is known to load is judged by the Suites of the package", async (t) => {
  const hit = {
    path: "test/focused.test.mjs",
    rule: "mocha/no-exclusive-tests",
  };
  // The Suite names one test file, so it does not load the focused one.
  const withoutFlag = nodeProject(t, "node --test test/math.test.js");
  const withFlag = nodeProject(t, "node --test --test-only test/math.test.js");

  const warned = await smellsRun(t, withoutFlag, [eslintAnswer([hit])]);
  const gated = await smellsRun(t, withFlag, [eslintAnswer([hit])]);

  assert.deepEqual(summary(warned.found), [
    ["focused-test-without-effect", "test/focused.test.mjs", false],
  ]);
  assert.deepEqual(summary(gated.found), [
    ["mocha/no-exclusive-tests", "test/focused.test.mjs", true],
  ]);
});

test("a focused test in a file that the probe of a Mocha package does not list stays a Gate", async (t) => {
  const original = copyProject(t, "committed-only");
  writeFileSync(join(original, "test", "node.test.mjs"), focusedFile);

  const { found } = await smellsRun(t, original, [
    {
      match: { cmd: "mocha-probe.js" },
      stdout:
        '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n',
    },
    eslintAnswer([
      { path: "test/node.test.mjs", rule: "mocha/no-exclusive-tests" },
    ]),
  ]);

  assert.deepEqual(summary(found), [
    ["mocha/no-exclusive-tests", "test/node.test.mjs", true],
  ]);
});

test("a focused test in a package whose Suites the tool does not know stays a Gate", async (t) => {
  const original = nodeProject(t, "node --test");
  const manifest = join(original, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    scripts: Record<string, string>;
  };
  delete pkg.scripts.test;
  writeFileSync(manifest, JSON.stringify(pkg, null, 2) + "\n");

  const { found } = await smellsRun(t, original, [
    eslintAnswer([
      { path: "test/focused.test.mjs", rule: "mocha/no-exclusive-tests" },
    ]),
  ]);

  assert.deepEqual(summary(found), [
    ["mocha/no-exclusive-tests", "test/focused.test.mjs", true],
  ]);
});
