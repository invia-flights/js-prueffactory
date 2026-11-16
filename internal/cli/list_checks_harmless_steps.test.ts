// Seam A without Docker: list-checks on a test script with a step that only
// checks (a type check, a format check) in front of the runner, and on the
// ways to start Mocha through npx, npm exec, a path or node.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { ListedTests } from "../checks/listing.ts";
import { call } from "./cli.testutil.ts";
import {
  listChecksJSON,
  noDockerEnv,
  projectWith,
  testdataProject,
} from "./listchecks.testutil.ts";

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

const leftOutCases: [step: string, kind: string][] = [
  ["tsc --noEmit -p .", "type-check"],
  ["tsc --noEmit", "type-check"],
  ["tsc -p tsconfig.test.json --noEmit", "type-check"],
  ["tsc --noEmit=true", "type-check"],
  ["tsc --noemit", "type-check"],
  ["npx tsc --noEmit", "type-check"],
  ["./node_modules/.bin/tsc --noEmit", "type-check"],
  ["prettier --check .", "format-check"],
  ["prettier -c .", "format-check"],
  ["prettier --list-different .", "format-check"],
  ["prettier -l .", "format-check"],
  ["npx prettier --check src", "format-check"],
];

for (const [step, kind] of leftOutCases) {
  test(`${step} in front of mocha is left out and mocha runs`, async (t) => {
    const tests = await testsOf(t, { test: `${step} && mocha test/` });
    assert.equal(tests.unsupported, null, tests.unsupported?.reason);
    assert.equal(tests.suites.length, 1);
    assert.equal(tests.suites[0]?.runner, "mocha");
    assert.deepEqual(tests.suites[0].args, ["test/"]);
    assert.deepEqual(tests.left_out, [{ step, script: "test", kind }]);
  });
}

test("a type check behind npm run is left out in the script it stands in", async (t) => {
  const tests = await testsOf(t, {
    test: "npm run check && mocha",
    check: "tsc --noEmit",
  });
  assert.equal(tests.unsupported, null, tests.unsupported?.reason);
  assert.equal(tests.suites.length, 1);
  assert.deepEqual(tests.left_out, [
    { step: "tsc --noEmit", script: "check", kind: "type-check" },
  ]);
});

for (const script of [
  "tsc && mocha",
  "tsc --build && mocha",
  "tsc -b && mocha",
  "tsc --noEmit false && mocha",
  "tsc --noEmit=false && mocha",
  "tsc --noEmit --watch && mocha",
  "prettier --write . && mocha",
  "prettier . && mocha",
  "prettier --check --write . && mocha",
  "prettier -l -w . && mocha",
]) {
  test(`${script} stays unsupported`, async (t) => {
    const tests = await testsOf(t, { test: script });
    assert.deepEqual(tests.suites, []);
    assert.deepEqual(tests.left_out, []);
    assert.equal(tests.unsupported?.code, "test_command_unsupported");
    const first = script.split(" && ")[0] ?? "";
    assert.ok(
      tests.unsupported.reason.includes(`the step \`${first}\``),
      tests.unsupported.reason,
    );
    assert.ok(
      tests.unsupported.reason.includes(
        `is not a test runner command (it starts with \`${first.split(" ")[0] ?? ""}\`)`,
      ),
      tests.unsupported.reason,
    );
  });
}

test("a script that holds only harmless steps has no test runner step", async (t) => {
  const tests = await testsOf(t, {
    test: "tsc --noEmit && prettier --check .",
  });
  assert.deepEqual(tests.suites, []);
  assert.equal(tests.unsupported?.code, "test_command_unsupported");
  assert.match(tests.unsupported.reason, /has no test runner step/);
});

const mochaStarts: [script: string, args: string[]][] = [
  ["npx mocha test/", ["test/"]],
  ["npx --no-install mocha test/", ["test/"]],
  ["npx --yes mocha test/", ["test/"]],
  ["npx -y mocha --recursive", ["--recursive"]],
  ["npx -- mocha test/", ["test/"]],
  ["npm exec mocha test/", ["test/"]],
  ["npm exec -- mocha test/", ["test/"]],
  ["npm exec --no mocha test/", ["test/"]],
  ["npm --silent exec mocha test/", ["test/"]],
  ["npm x mocha test/", ["test/"]],
  ["./node_modules/.bin/mocha test/", ["test/"]],
  ["node_modules/.bin/mocha test/", ["test/"]],
  ["node node_modules/mocha/bin/mocha.js test/", ["test/"]],
  ["node ./node_modules/mocha/bin/mocha test/", ["test/"]],
  ["node node_modules/mocha/bin/_mocha test/", ["test/"]],
  ["c8 npx mocha test/", ["test/"]],
  ["cross-env NODE_ENV=test npx mocha test/", ["test/"]],
];

for (const [script, args] of mochaStarts) {
  test(`${script} is a Mocha Suite with its arguments`, async (t) => {
    const tests = await testsOf(t, { test: script });
    assert.equal(tests.unsupported, null, tests.unsupported?.reason);
    assert.equal(tests.suites.length, 1);
    assert.equal(tests.suites[0]?.runner, "mocha");
    assert.deepEqual(tests.suites[0].args, args);
  });
}

test("a start of Mocha through npx keeps the environment of the step", async (t) => {
  const tests = await testsOf(t, { test: "NODE_ENV=test npx mocha" });
  assert.equal(tests.unsupported, null, tests.unsupported?.reason);
  // The JSON of list-checks holds a plain object where the type says Map.
  assert.deepEqual(tests.suites[0]?.env, { NODE_ENV: "test" });
});

for (const [script, name] of [
  ["npx jest", "Jest"],
  ["npx --no-install jest", "Jest"],
  ["npm exec jest", "Jest"],
  ["npx vitest run", "Vitest"],
] as const) {
  test(`${script} stays unsupported with the runner named`, async (t) => {
    const tests = await testsOf(t, { test: script });
    assert.deepEqual(tests.suites, []);
    assert.equal(tests.unsupported?.code, "test_runner_unsupported");
    assert.ok(
      tests.unsupported.reason.includes(name),
      tests.unsupported.reason,
    );
  });
}

for (const script of [
  "npx cowsay hello",
  "npx --no-install ./scripts/prepare.sh",
  "npx -p mocha-extra some-tool",
  "npx",
  "npm exec cowsay",
]) {
  test(`${script} stays unsupported as no test runner command`, async (t) => {
    const tests = await testsOf(t, { test: script });
    assert.deepEqual(tests.suites, []);
    assert.equal(tests.unsupported?.code, "test_command_unsupported");
  });
}

test("npx with a program that is no runner gives today's reason", async (t) => {
  const tests = await testsOf(t, { test: "npx cowsay hello" });
  assert.ok(
    tests.unsupported?.reason.includes(
      "is not a test runner command (it starts with `npx`)",
    ),
    tests.unsupported?.reason,
  );
});

test("node with an option in front of Mocha's start file stays unsupported", async (t) => {
  const tests = await testsOf(t, {
    test: "node --max-old-space-size=4096 node_modules/mocha/bin/mocha.js",
  });
  assert.deepEqual(tests.suites, []);
  assert.equal(tests.unsupported?.code, "test_command_unsupported");
});

test("the test project with a type check and a format check in front of npx mocha lists both as left out", async (t) => {
  const dir = testdataProject("type-check-before-mocha");
  const l = await listChecksJSON(t, dir, "--format", "json");
  const tests = l.contexts.find((c) => c.tests !== null)?.tests;
  assert.ok(tests);
  assert.equal(tests.unsupported, null);
  assert.deepEqual(
    tests.suites.map((s) => [s.origin, s.runner]),
    [["scripts.test", "mocha"]],
  );
  assert.deepEqual(
    tests.left_out.map((o) => [o.step, o.kind]),
    [
      ["tsc --noEmit", "type-check"],
      ["prettier --check .", "format-check"],
    ],
  );

  const r = await call(noDockerEnv(t), "list-checks", dir);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(
    r.stdout.includes(
      "left out: `tsc --noEmit` in `test` (a type check that writes no file; the type Checks cover it)",
    ),
    r.stdout,
  );
  assert.ok(
    r.stdout.includes(
      "left out: `prettier --check .` in `test` (a format check that changes no file)",
    ),
    r.stdout,
  );
});
