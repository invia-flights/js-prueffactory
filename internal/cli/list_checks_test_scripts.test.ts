// Seam A without Docker: list-checks on the test script of a package and on
// the scripts it runs through `npm run`. What a user sees of the script is the
// tests entry of the package Context: the Suites in the order they run, with
// the runner, the arguments, the environment, the wrapper that is dropped and
// the origin; the steps that are left out; and the reason with its code when
// the tests are unsupported. Discovery reads the scripts of the package.json
// only and runs nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { quote } from "../resultset/quote.ts";
import { envOf, testsOf } from "./listchecks.testutil.ts";

type WantSuite = [
  origin: string,
  runner: string,
  args: string[],
  env: Record<string, string>,
];

// onlyRunners ends every reason a test command is refused.
const onlyRunners =
  "js-prueffactory runs only `mocha …` and `node … --test …`, and chains of them and of npm scripts that hold them joined with `&&`";

test("a chain of script references becomes one suite per step", async (t) => {
  const cases: [string, Record<string, string>, WantSuite[]][] = [
    [
      "two references",
      {
        test: "npm run test:unit && npm run test:api",
        "test:unit": "mocha --config test/config/mocha-unit.js",
        "test:api": "mocha --config test/config/mocha-api.js",
      },
      [
        ["test:unit", "mocha", ["--config", "test/config/mocha-unit.js"], {}],
        ["test:api", "mocha", ["--config", "test/config/mocha-api.js"], {}],
      ],
    ],
    [
      "run-script and npm options in front of the name",
      {
        test: "npm run-script a && npm --silent run b && npm run --silent c",
        a: "mocha a",
        b: "mocha b",
        c: "node --test c",
      },
      [
        ["a", "mocha", ["a"], {}],
        ["b", "mocha", ["b"], {}],
        ["c", "node:test", ["--test", "c"], {}],
      ],
    ],
    [
      "an option with a value in front of the name",
      { test: "npm --loglevel silent run a", a: "mocha a" },
      [["a", "mocha", ["a"], {}]],
    ],
    [
      "nested chain",
      {
        test: "npm run test:all",
        "test:all": "npm run a && npm run b",
        a: "mocha a",
        b: "mocha b",
      },
      [
        ["a", "mocha", ["a"], {}],
        ["b", "mocha", ["b"], {}],
      ],
    ],
    [
      "runner steps written directly, with env and cross-env",
      { test: "NODE_ENV=test mocha unit && cross-env LOG=off c8 mocha api" },
      [
        ["scripts.test#1", "mocha", ["unit"], { NODE_ENV: "test" }],
        ["scripts.test#2", "mocha", ["api"], { LOG: "off" }],
      ],
    ],
    [
      "environment in front of a reference reaches the suite",
      { test: "cross-env NODE_ENV=test npm run a", a: "LOG=off mocha a" },
      [["a", "mocha", ["a"], { NODE_ENV: "test", LOG: "off" }]],
    ],
    [
      "mocha and node:test mixed",
      { test: "npm run a && node --test b", a: "mocha a" },
      [
        ["a", "mocha", ["a"], {}],
        ["scripts.test", "node:test", ["--test", "b"], {}],
      ],
    ],
    [
      "arguments after -- go to a single runner command",
      { test: "npm run a -- --grep slow", a: "mocha a" },
      [["a", "mocha", ["a", "--grep", "slow"], {}]],
    ],
    [
      "npm options after the name before -- are ignored",
      { test: "npm run a --silent -- --exit", a: "mocha a" },
      [["a", "mocha", ["a", "--exit"], {}]],
    ],
    [
      "a script used twice is two suites with distinct names",
      { test: "npm run a && npm run a", a: "mocha a" },
      [
        ["a#1", "mocha", ["a"], {}],
        ["a#2", "mocha", ["a"], {}],
      ],
    ],
    [
      "npm test refers to the test script of the package",
      { test: "mocha", ci: "npm test" },
      [["scripts.test", "mocha", [], {}]],
    ],
    [
      "depth five is allowed",
      {
        test: "npm run s1",
        s1: "npm run s2",
        s2: "npm run s3",
        s3: "npm run s4",
        s4: "npm run s5",
        s5: "mocha",
      },
      [["s5", "mocha", [], {}]],
    ],
  ];
  for (const [name, input, want] of cases) {
    await t.test(name, async (tt) => {
      const got = await testsOf(tt, input);
      assert.equal(got.unsupported, null, got.unsupported?.reason);
      assert.equal(got.script, input.test, "the text of scripts.test");
      assert.deepEqual(
        got.suites.map((s) => [s.origin, s.runner, s.args, envOf(s)]),
        want,
      );
    });
  }
});

test("a chain with too many references is refused with the limit", async (t) => {
  // Every level references the next one three times: within the depth
  // limit, but 3^5 suites in total.
  const input: Record<string, string> = {
    test: "npm run s1 && npm run s1 && npm run s1",
    s5: "mocha",
  };
  for (let i = 1; i < 5; i++) {
    const next = `s${String(i + 1)}`;
    input[`s${String(i)}`] =
      `npm run ${next} && npm run ${next} && npm run ${next}`;
  }
  const got = await testsOf(t, input);
  assert.equal(got.unsupported?.code, "test_command_unsupported");
  assert.ok(got.unsupported.reason.includes("more than 64"));
});

test("a chain drops the wrapper of each step", async (t) => {
  const got = await testsOf(t, {
    test: "npm run a && npm run b",
    a: "c8 mocha a",
    b: "mocha b",
  });
  assert.equal(got.unsupported, null);
  assert.deepEqual(
    got.suites.map((s) => s.dropped),
    ["c8", ""],
  );
});

// Spec 17, ticket 18, finding G5: the Go build read `c8 npm run a` as a
// wrapper around something else and refused it. The oracle entry of that
// script (go-oracle.json) was dropped; this test states the answer.
test("a wrapper around an npm step resolves the script", async (t) => {
  const got = await testsOf(t, {
    test: "c8 npm run a",
    a: "mocha --recursive",
  });
  assert.equal(got.unsupported, null);
  assert.equal(got.suites.length, 1);
  const s = got.suites[0];
  assert.ok(s);
  assert.deepEqual(
    [s.origin, s.runner, s.args, s.dropped],
    ["a", "mocha", ["--recursive"], "c8"],
  );
});

test("a wrapper around npm run keeps the wrapper of the script it reaches", async (t) => {
  const got = await testsOf(t, { test: "nyc npm run a", a: "c8 mocha" });
  assert.equal(got.unsupported, null);
  assert.equal(got.suites[0]?.dropped, "nyc c8");
});

test("a chain leaves out lint steps", async (t) => {
  const got = await testsOf(t, {
    test: "npm run lint && eslint . && biome check && mocha",
    lint: "eslint src",
  });
  assert.equal(got.unsupported, null);
  assert.deepEqual(
    got.suites.map((s) => s.runner),
    ["mocha"],
  );
  assert.deepEqual(
    got.left_out.map((l) => `${l.step} in ${l.script}`),
    ["eslint src in lint", "eslint . in test", "biome check in test"],
  );
});

test("a chain refuses what it cannot run and names the step", async (t) => {
  const cases: [string, Record<string, string>, string, string[]][] = [
    [
      "or-chain",
      { test: "npm run a || npm run b", a: "mocha", b: "mocha" },
      "test_command_unsupported",
      ["||", "`npm run a || npm run b`"],
    ],
    [
      "semicolon",
      { test: "mocha a; mocha b" },
      "test_command_unsupported",
      [";"],
    ],
    [
      "pipe",
      { test: "npm run a | tee x", a: "mocha" },
      "test_command_unsupported",
      ["|"],
    ],
    [
      "single ampersand",
      { test: "mocha a & mocha b" },
      "test_command_unsupported",
      ["&"],
    ],
    [
      "shell syntax in a referenced script",
      { test: "npm run a", a: "mocha || true" },
      "test_command_unsupported",
      ["||", "`a`"],
    ],
    [
      "shell script step",
      { test: "npm run a && ./scripts/it.sh", a: "mocha" },
      "test_command_unsupported",
      ["the step `./scripts/it.sh` of the test script"],
    ],
    [
      "shell script step in a referenced script",
      { test: "npm run all", all: "mocha a && sh run.sh" },
      "test_command_unsupported",
      ["`sh run.sh`", "`all`"],
    ],
    [
      "tsc step",
      { test: "tsc && mocha" },
      "test_command_unsupported",
      ["`tsc`"],
    ],
    [
      "jest step",
      { test: "npm run a && jest", a: "mocha" },
      "test_runner_unsupported",
      ["Jest"],
    ],
    [
      "jest in a referenced script",
      { test: "npm run a", a: "jest --ci" },
      "test_runner_unsupported",
      ["Jest", "`a`"],
    ],
    [
      "missing script",
      { test: "npm run nope && mocha" },
      "test_command_unsupported",
      ["`nope`", "does not exist"],
    ],
    [
      "reference cycle",
      { test: "npm run a", a: "npm run b && mocha", b: "npm run a" },
      "test_command_unsupported",
      ["cycle", "test -> a -> b -> a"],
    ],
    [
      "npm test inside the test script",
      { test: "npm test && mocha" },
      "test_command_unsupported",
      ["cycle"],
    ],
    [
      "too deep",
      {
        test: "npm run s1",
        s1: "npm run s2",
        s2: "npm run s3",
        s3: "npm run s4",
        s4: "npm run s5",
        s5: "npm run s6",
        s6: "mocha",
      },
      "test_command_unsupported",
      ["more than 5 levels", "`s6`"],
    ],
    [
      "pretest",
      {
        test: "npm run a && npm run b",
        a: "mocha",
        b: "mocha",
        pretest: "npm run build",
      },
      "test_command_unsupported",
      ["`pretest`"],
    ],
    [
      "posttest",
      { test: "mocha", posttest: "echo done" },
      "test_command_unsupported",
      ["`posttest`"],
    ],
    [
      "pretest:unit",
      {
        test: "npm run test:unit && npm run test:api",
        "test:unit": "mocha u",
        "test:api": "mocha a",
        "pretest:unit": "x",
      },
      "test_command_unsupported",
      ["`pretest:unit`", "`test:unit`"],
    ],
    [
      "post script",
      {
        test: "npm run unit && npm run api",
        unit: "mocha u",
        api: "mocha a",
        postunit: "x",
      },
      "test_command_unsupported",
      ["`postunit`"],
    ],
    [
      "workspace option",
      { test: "npm run a -w pkg && mocha", a: "mocha" },
      "test_command_unsupported",
      ["-w", "workspace"],
    ],
    [
      "workspace long option",
      { test: "npm run a --workspaces", a: "mocha" },
      "test_command_unsupported",
      ["--workspaces"],
    ],
    [
      "prefix option",
      { test: "npm --prefix sub run a", a: "mocha" },
      "test_command_unsupported",
      ["--prefix"],
    ],
    [
      "arguments on a chain",
      { test: "npm run all -- --exit", all: "mocha a && mocha b" },
      "test_command_unsupported",
      ["arguments after `--`", "`all`"],
    ],
    [
      "only lint steps",
      { test: "eslint . && biome check" },
      "test_command_unsupported",
      ["no test runner step"],
    ],
    [
      "empty step",
      { test: "mocha && " },
      "test_command_unsupported",
      ["empty"],
    ],
    [
      "c8 around npm test",
      { test: "c8 npm test" },
      "test_command_unsupported",
      ["cycle", "test -> test"],
    ],
    [
      "a word between c8 and npm",
      { test: "c8 ./setup.sh npm run a", a: "mocha" },
      "test_command_unsupported",
      ["`./setup.sh`", "c8"],
    ],
    [
      "unterminated quote",
      { test: 'npm run a && mocha "x', a: "mocha" },
      "test_command_unsupported",
      ["quote"],
    ],
    [
      "npm run without a name",
      { test: "npm run" },
      "test_command_unsupported",
      ["names no script"],
    ],
    [
      "another npm command",
      { test: "npm ci && mocha" },
      "test_command_unsupported",
      ["`npm ci`"],
    ],
  ];
  for (const [name, input, code, want] of cases) {
    await t.test(name, async (tt) => {
      const got = await testsOf(tt, input);
      assert.ok(got.unsupported, "supported");
      assert.deepEqual(got.suites, [], "unsupported tests keep no suites");
      assert.equal(got.unsupported.code, code, got.unsupported.reason);
      for (const w of want) {
        assert.ok(
          got.unsupported.reason.includes(w),
          `${got.unsupported.reason} lacks ${w}`,
        );
      }
    });
  }
});

// Spec 22 (finding G8): a reason that quotes a script quotes the refused step
// alone, with the script it stands in; the Go build quoted the whole script.
// These are the scripts of the Go oracle (testdata/go-oracle.json) whose
// reason changed on purpose; their entries are dropped from it and this
// table states the new reasons. The other entries keep their recorded reason.
test("a reason names the refused step and not the whole script", async (t) => {
  const cases: [Record<string, string>, string][] = [
    [
      { a: "mocha", test: "npm run a && ./scripts/it.sh" },
      `the step \`./scripts/it.sh\` of the test script is not a test runner command (it starts with \`./scripts/it.sh\`); ${onlyRunners}`,
    ],
    [
      { all: "mocha a && sh run.sh", test: "npm run all" },
      `the step \`sh run.sh\` of the npm script \`all\` is not a test runner command (it starts with \`sh\`); ${onlyRunners}`,
    ],
    [
      { test: "tsc && mocha" },
      `the step \`tsc\` of the test script is not a test runner command (it starts with \`tsc\`); ${onlyRunners}`,
    ],
    [
      { a: "mocha", test: "npm run a && jest" },
      `the step \`jest\` of the test script runs Jest, which is not supported; ${onlyRunners}`,
    ],
    [
      { test: "npm run nope && mocha" },
      `the step \`npm run nope\` of the test script refers to the script \`nope\`, which does not exist in the package.json; ${onlyRunners}`,
    ],
    [
      { test: "npm test && mocha" },
      `the step \`npm test\` of the test script refers to the script \`test\` again, a reference cycle (\`test -> test\`); ${onlyRunners}`,
    ],
    [
      { a: "mocha", test: "npm run a -w pkg && mocha" },
      `the step \`npm run a -w pkg\` of the test script uses the npm option \`-w\`, which selects another package (workspace options are not supported); ${onlyRunners}`,
    ],
    [
      { a: "mocha", test: 'npm run a && mocha "x' },
      'the step `mocha "x` of the test script has an unterminated quote',
    ],
    [
      { test: "npm ci && mocha" },
      `the step \`npm ci\` of the test script runs \`npm ci\`, and only \`npm run\`, \`npm run-script\` and \`npm test\` are followed; ${onlyRunners}`,
    ],
    [
      { test: "npm run lint && mocha" },
      `the step \`npm run lint\` of the test script refers to the script \`lint\`, which does not exist in the package.json; ${onlyRunners}`,
    ],
    [
      { test: "mocha `ls test`" },
      `the test script \`\` mocha \`ls test\` \`\` uses shell syntax (\`\` \` \`\`) and is not run through a shell; ${onlyRunners}`,
    ],
  ];
  for (const [input, reason] of cases) {
    const got = await testsOf(t, input);
    assert.equal(got.unsupported?.reason, reason, JSON.stringify(input));
  }
});

// A single test script, read as words and never run through a shell. These
// cases are the awkward strings real projects have.
test("a test script is read as a Mocha or node:test Suite", async (t) => {
  const cases: [
    string,
    string,
    string,
    string[],
    Record<string, string>,
    string,
  ][] = [
    ["plain mocha", "mocha", "mocha", [], {}, ""],
    [
      "quoted paths and a config",
      `mocha 'test/api' "test/unit" --config test/mocha-opts.js`,
      "mocha",
      ["test/api", "test/unit", "--config", "test/mocha-opts.js"],
      {},
      "",
    ],
    [
      "quoted glob stays one word",
      `mocha "test/**/*.test.js" --exit`,
      "mocha",
      ["test/**/*.test.js", "--exit"],
      {},
      "",
    ],
    [
      "leading assignments",
      "NODE_ENV=test TZ=UTC mocha --exit",
      "mocha",
      ["--exit"],
      { NODE_ENV: "test", TZ: "UTC" },
      "",
    ],
    [
      "quoted assignment value",
      `NODE_OPTIONS="--max-old-space-size=4096 --no-warnings" mocha`,
      "mocha",
      [],
      { NODE_OPTIONS: "--max-old-space-size=4096 --no-warnings" },
      "",
    ],
    [
      "cross-env",
      "cross-env NODE_ENV=test LOG_LEVEL=silent mocha test/",
      "mocha",
      ["test/"],
      { NODE_ENV: "test", LOG_LEVEL: "silent" },
      "",
    ],
    [
      "assignments before cross-env",
      "CI=1 cross-env NODE_ENV=test mocha",
      "mocha",
      [],
      { CI: "1", NODE_ENV: "test" },
      "",
    ],
    [
      "c8 is dropped with its options",
      "c8 --reporter=lcov --check-coverage mocha test/",
      "mocha",
      ["test/"],
      {},
      "c8 --reporter=lcov --check-coverage",
    ],
    [
      "nyc with separate option values",
      "nyc --reporter lcov --exclude test mocha --recursive",
      "mocha",
      ["--recursive"],
      {},
      "nyc --reporter lcov --exclude test",
    ],
    [
      "env, cross-env and c8 together",
      "cross-env NODE_ENV=test c8 mocha",
      "mocha",
      [],
      { NODE_ENV: "test" },
      "c8",
    ],
    [
      "mocha from node_modules",
      "./node_modules/.bin/mocha --exit",
      "mocha",
      ["--exit"],
      {},
      "",
    ],
    ["node --test", "node --test", "node:test", ["--test"], {}, ""],
    [
      "node --test with a glob",
      `node --test 'test/**/*.test.js'`,
      "node:test",
      ["--test", "test/**/*.test.js"],
      {},
      "",
    ],
    [
      "node with flags before --test",
      "NODE_ENV=test node --import ./setup.mjs --test test/",
      "node:test",
      ["--import", "./setup.mjs", "--test", "test/"],
      { NODE_ENV: "test" },
      "",
    ],
  ];
  for (const [name, script, runner, args, env, dropped] of cases) {
    await t.test(name, async (tt) => {
      const tests = await testsOf(tt, { test: script });
      assert.equal(tests.unsupported, null, tests.unsupported?.reason);
      assert.equal(tests.suites.length, 1);
      const got = tests.suites[0];
      assert.ok(got);
      assert.equal(got.origin, "scripts.test");
      assert.equal(got.runner, runner);
      assert.deepEqual(got.args, args);
      assert.deepEqual(envOf(got), env);
      assert.equal(got.dropped, dropped);
      assert.equal(tests.script, script);
    });
  }
});

test("a test script that cannot be run directly is refused with its reason", async (t) => {
  const cases: [string, string, string, string[]][] = [
    ["jest", "jest --ci", "test_runner_unsupported", ["Jest", "jest --ci"]],
    ["vitest", "vitest run", "test_runner_unsupported", ["Vitest"]],
    [
      "jest behind cross-env",
      "cross-env NODE_ENV=test jest",
      "test_runner_unsupported",
      ["Jest"],
    ],
    ["jest behind npx", "npx jest", "test_runner_unsupported", ["Jest"]],
    ["ava", "ava", "test_runner_unsupported", ["AVA"]],
    ["tap", "tap", "test_runner_unsupported", ["tap"]],
    ["jasmine", "jasmine", "test_runner_unsupported", ["Jasmine"]],
    ["karma", "karma start", "test_runner_unsupported", ["Karma"]],
    [
      "playwright",
      "playwright test",
      "test_runner_unsupported",
      ["Playwright"],
    ],
    [
      "and-chain",
      "npm run lint && mocha",
      "test_command_unsupported",
      ["the step `npm run lint` of the test script", "&&"],
    ],
    ["pipe", "mocha | tee out.log", "test_command_unsupported", ["|"]],
    ["semicolon", "mocha; echo done", "test_command_unsupported", [";"]],
    ["redirect", "mocha > out.txt", "test_command_unsupported", [">"]],
    [
      "command substitution",
      "mocha $(ls test)",
      "test_command_unsupported",
      ["$"],
    ],
    [
      "variable expansion",
      "mocha $TEST_DIR",
      "test_command_unsupported",
      ["$"],
    ],
    [
      "variable in double quotes",
      `mocha "$TEST_DIR"`,
      "test_command_unsupported",
      ["$"],
    ],
    ["backticks", "mocha `ls test`", "test_command_unsupported", ["`"]],
    [
      "script runner",
      "node scripts/run-tests.js",
      "test_command_unsupported",
      ["node scripts/run-tests.js"],
    ],
    [
      "npm run",
      "npm run test:unit",
      "test_command_unsupported",
      ["npm run test:unit"],
    ],
    [
      "unterminated quote",
      `mocha "test`,
      "test_command_unsupported",
      ["quote"],
    ],
    [
      "shell cross-env",
      "cross-env-shell NODE_ENV=test mocha",
      "test_command_unsupported",
      ["cross-env-shell"],
    ],
    [
      "c8 without a runner",
      "c8 npm test",
      "test_command_unsupported",
      ["c8 npm test"],
    ],
    [
      "assignments only",
      "NODE_ENV=test",
      "test_command_unsupported",
      ["NODE_ENV=test"],
    ],
  ];
  for (const [name, script, code, want] of cases) {
    await t.test(name, async (tt) => {
      const got = await testsOf(tt, { test: script });
      assert.ok(got.unsupported, "supported");
      assert.deepEqual(got.suites, [], "unsupported tests keep no suites");
      assert.equal(got.unsupported.code, code, got.unsupported.reason);
      for (const w of want) {
        assert.ok(
          got.unsupported.reason.includes(w),
          `${got.unsupported.reason} lacks ${w}`,
        );
      }
      if (script.includes("&&")) {
        // A chain is not quoted whole: the reason names the refused step
        // (spec 22, finding G8).
        assert.ok(!got.unsupported.reason.includes(quote(script)));
        return;
      }
      assert.ok(got.unsupported.reason.includes(script));
      // The script is project text: report.md shows it as a code span.
      assert.ok(got.unsupported.reason.includes(quote(script)));
    });
  }
});
