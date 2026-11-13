// Seam A without Docker: list-checks shows what the tool reads after a
// wrapper (`c8`, `nyc`) of a test script: the wrapper's own options, the
// `cross-env` assignments, an `npm run` step, and the refusal of a word it
// cannot place.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { ListedTests } from "../checks/listing.ts";
import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";

async function testsOf(
  t: TestContext,
  scripts: Record<string, string>,
): Promise<ListedTests> {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({ name: "demo", scripts }),
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const tests = l.contexts.find((c) => c.tests !== null)?.tests;
  assert.ok(tests, "the package has no tests entry");
  return tests;
}

function envOf(s: { env: unknown }): Record<string, string> {
  // The JSON of list-checks holds a plain object where the type says Map.
  return (s.env ?? {}) as Record<string, string>;
}

test("an assignment of cross-env behind c8 reaches the Suite", async (t) => {
  const tests = await testsOf(t, { test: "c8 cross-env NODE_ENV=test mocha" });
  assert.equal(tests.unsupported, null);
  assert.equal(tests.suites.length, 1);
  const s = tests.suites[0];
  assert.ok(s);
  assert.equal(s.runner, "mocha");
  assert.deepEqual(envOf(s), { NODE_ENV: "test" });
});

test("assignments before the wrapper, between two wrappers and after cross-env reach the Suite", async (t) => {
  const tests = await testsOf(t, {
    test: "A=1 c8 cross-env B=2 nyc cross-env C=3 D=4 mocha --recursive",
  });
  assert.equal(tests.unsupported, null);
  const s = tests.suites[0];
  assert.ok(s);
  assert.equal(s.runner, "mocha");
  assert.deepEqual(s.args, ["--recursive"]);
  assert.deepEqual(envOf(s), { A: "1", B: "2", C: "3", D: "4" });
});

test("an assignment right after a wrapper reaches the Suite", async (t) => {
  const tests = await testsOf(t, { test: "c8 NODE_ENV=test mocha" });
  assert.equal(tests.unsupported, null);
  assert.deepEqual(envOf(tests.suites[0] ?? { env: null }), {
    NODE_ENV: "test",
  });
});

test("the wrappers stay named in the Suite as not run", async (t) => {
  const tests = await testsOf(t, {
    test: "c8 --reporter lcov cross-env NODE_ENV=test mocha",
  });
  assert.equal(tests.unsupported, null);
  assert.equal(tests.suites[0]?.dropped, "c8 --reporter lcov");
});

test("a wrapper in front of npm run resolves the script with its arguments", async (t) => {
  const tests = await testsOf(t, {
    test: "nyc npm run mocha",
    mocha: "mocha --recursive test/unit",
  });
  assert.equal(tests.unsupported, null);
  assert.equal(tests.suites.length, 1);
  const s = tests.suites[0];
  assert.ok(s);
  assert.equal(s.runner, "mocha");
  assert.equal(s.origin, "mocha");
  assert.deepEqual(s.args, ["--recursive", "test/unit"]);
  assert.equal(s.dropped, "nyc");
});

test("the assignments of cross-env in front of npm run reach the script's Suite", async (t) => {
  const tests = await testsOf(t, {
    test: "c8 cross-env NODE_ENV=test npm run unit -- --bail",
    unit: "mocha test/unit",
  });
  assert.equal(tests.unsupported, null);
  const s = tests.suites[0];
  assert.ok(s);
  assert.deepEqual(s.args, ["test/unit", "--bail"]);
  assert.deepEqual(envOf(s), { NODE_ENV: "test" });
});

test("node with --test after a script of the project is no node:test Suite", async (t) => {
  const tests = await testsOf(t, { test: "node test/run.js --test" });
  assert.deepEqual(tests.suites, []);
  assert.equal(tests.unsupported?.code, "test_command_unsupported");
  assert.match(tests.unsupported.reason, /script of the project/);
  assert.ok(tests.unsupported.reason.includes("`test/run.js`"));
});

for (const script of [
  "node --test test/",
  "node --import ./setup.mjs --test",
  "c8 node --test",
  "node --require ./a.js --test test/",
]) {
  test(`${script} stays a node:test Suite`, async (t) => {
    const tests = await testsOf(t, { test: script });
    assert.equal(tests.unsupported, null);
    assert.equal(tests.suites[0]?.runner, "node:test");
  });
}

const wrapperOptions: [string, string[]][] = [
  [
    "c8",
    [
      "--all",
      "-a",
      "--check-coverage",
      "--100",
      "--per-file",
      "--clean=false",
      "--no-clean",
      "--allowExternal",
      "--skipFull",
      "--exclude-node-modules",
      "--reporter lcov",
      "-r text",
      "--reporter=lcov",
      "--reports-dir coverage",
      "-o cov",
      "--include src/**",
      "-n src",
      "--exclude test/**",
      "-x test",
      "--extension .js",
      "-e .ts",
      "--config .c8rc",
      "-c .c8rc",
      "--lines 90",
      "--branches 80",
      "--functions 70",
      "--statements 60",
      "--temp-directory tmp",
      "--src lib",
    ],
  ],
  [
    "nyc",
    [
      "--all",
      "-a",
      "--silent",
      "-s",
      "--check-coverage",
      "--per-file",
      "--exclude-node-modules",
      "--cache",
      "--clean=false",
      "--no-clean",
      "--skip-full",
      "--es-modules",
      "--reporter lcov",
      "-r text",
      "--reporter=lcov",
      "--report-dir coverage",
      "--temp-dir tmp",
      "-t tmp",
      "--include src/**",
      "-n src",
      "--exclude test/**",
      "-x test",
      "--extension .js",
      "-e .ts",
      "--require ts-node/register",
      "-i ts-node/register",
      "--lines 90",
      "--branches 80",
      "--functions 70",
      "--statements 60",
      "--cwd .",
      "--nycrc-path .nycrc",
    ],
  ],
];

for (const [wrapper, options] of wrapperOptions) {
  for (const option of options) {
    test(`${wrapper} ${option} is skipped, with or without its value`, async (t) => {
      const tests = await testsOf(t, {
        test: `${wrapper} ${option} mocha test/unit`,
      });
      assert.equal(tests.unsupported, null, tests.unsupported?.reason);
      const s = tests.suites[0];
      assert.ok(s);
      assert.equal(s.runner, "mocha");
      assert.deepEqual(s.args, ["test/unit"]);
      assert.equal(s.dropped, `${wrapper} ${option}`);
    });
  }
}

test("an option that is not in the table of the wrapper makes the step unsupported", async (t) => {
  const tests = await testsOf(t, { test: "c8 --frobnicate mocha" });
  assert.deepEqual(tests.suites, []);
  assert.equal(tests.unsupported?.code, "test_command_unsupported");
  assert.ok(tests.unsupported.reason.includes("`--frobnicate`"));
  assert.ok(tests.unsupported.reason.includes("c8"));
});

test("a word between wrapper and runner makes the step unsupported and the reason names it", async (t) => {
  const tests = await testsOf(t, { test: "nyc ./scripts/prepare.sh mocha" });
  assert.deepEqual(tests.suites, []);
  assert.equal(tests.unsupported?.code, "test_command_unsupported");
  assert.ok(tests.unsupported.reason.includes("`./scripts/prepare.sh`"));
  assert.ok(tests.unsupported.reason.includes("nyc"));
});

test("a word with unusual characters is shown as a placeholder in the reason", async (t) => {
  const tests = await testsOf(t, { test: "c8 'a\"b[x](y)' mocha" });
  assert.equal(tests.unsupported?.code, "test_command_unsupported");
  assert.ok(
    tests.unsupported.reason.includes(
      "the word `(command with unusual characters)` after c8",
    ),
  );
});

test("a wrapper in front of a runner the tool does not run names the runner", async (t) => {
  const tests = await testsOf(t, { test: "c8 jest" });
  assert.equal(tests.unsupported?.code, "test_runner_unsupported");
  assert.ok(tests.unsupported.reason.includes("Jest"));
});

test("a wrapper with nothing after it makes the step unsupported", async (t) => {
  const tests = await testsOf(t, { test: "c8 --all" });
  assert.equal(tests.unsupported?.code, "test_command_unsupported");
});
