// One table for the words of an `npm` step and one for the options of `node`
// that take a value, with the cases of the readers that used to have a copy of
// each: the test chain (testchain.ts), the Init services (init_services.ts),
// the start command (checks/start_command.ts) and the arguments of
// `node --test` (nodetestargs.ts). Every reader answers the same script the
// same way; the rules a reader adds on top (what a command or a stray word
// means for it) stand in its own tests.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  nodeEntryToken,
  npmRunScript,
  parseStartScript,
} from "../checks/start_command.ts";
import { initCommandOf } from "./init_services.ts";
import { nodeOptionTakesValue } from "./node_options.ts";
import { parseNodeTestArgs } from "./nodetestargs.ts";
import { type NpmRun, parseNpmRun } from "./npm_run.ts";
import { isNodeTest } from "./testcommand.ts";
import { resolveTestScript, splitSteps } from "./testchain.ts";

function script(
  command: string,
  name: string,
  extra: string[] = [],
  stray: string | null = null,
): NpmRun {
  return { kind: "script", command, script: name, extra, stray };
}

const npmCases: [words: string, want: NpmRun][] = [
  ["run build", script("run", "build")],
  ["run-script build", script("run-script", "build")],
  ["run build -- --watch --x=1", script("run", "build", ["--watch", "--x=1"])],
  ["run build --", script("run", "build")],
  ["run -- build", { kind: "no-script", command: "run" }],
  ["run", { kind: "no-script", command: "run" }],
  ["run-script", { kind: "no-script", command: "run-script" }],
  ["--silent run build", script("run", "build")],
  ["--loglevel silent run build", script("run", "build")],
  ["--loglevel=silent run build", script("run", "build")],
  ["run --silent build", script("run", "build")],
  ["run --loglevel silent build", script("run", "build")],
  ["run build --silent -- x", script("run", "build", ["x"])],
  ["run build extra", script("run", "build", [], "extra")],
  ["run build extra -- x", script("run", "build", [], "extra")],
  ["test", script("test", "test")],
  ["t", script("t", "test")],
  ["tst -- --grep x", script("tst", "test", ["--grep", "x"])],
  ["start", script("start", "start")],
  ["start --workspaces", script("start", "start")],
  ["start x y", script("start", "start")],
  ["run --workspaces build", { kind: "workspace", option: "--workspaces" }],
  ["--prefix sub run build", { kind: "workspace", option: "--prefix" }],
  ["-w pkg run build", { kind: "workspace", option: "-w" }],
  [
    "--workspace=pkg run build",
    { kind: "workspace", option: "--workspace=pkg" },
  ],
  ["run build --workspaces", { kind: "workspace", option: "--workspaces" }],
  ["test --workspaces", { kind: "workspace", option: "--workspaces" }],
  ["--workspaces", { kind: "workspace", option: "--workspaces" }],
  ["", { kind: "no-command" }],
  ["--silent", { kind: "no-command" }],
  ["install", { kind: "other", command: "install" }],
  ["exec mocha", { kind: "other", command: "exec" }],
  ["ci --workspaces", { kind: "other", command: "ci" }],
];

for (const [text, want] of npmCases) {
  test(`parseNpmRun: npm ${text}`, () => {
    const words = text === "" ? [] : text.split(" ");
    assert.deepEqual(parseNpmRun(words), want);
  });
}

test("parseNpmRun starts at the word it is given", () => {
  assert.deepEqual(
    parseNpmRun(["npm", "run", "build"], 1),
    script("run", "build"),
  );
});

// chainOf resolves a test script whose steps are `step`, with a script `a`
// that holds Mocha.
function chainOf(step: string) {
  return resolveTestScript(
    new Map([
      ["test", step],
      ["a", "mocha"],
    ]),
  );
}

function wordsOf(step: string): string[] {
  return splitSteps(step).steps[0]?.words ?? [];
}

// A step that runs the script `a`: the Init services, the start command and
// the test chain take the same script out of it.
const readScripts = [
  "npm run a",
  "npm run-script a",
  "npm run a -- --watch",
  "npm --silent run a",
  "npm --loglevel silent run a",
  "npm --loglevel=silent run a",
  "npm run --silent a",
  "npm run a --silent",
];

for (const step of readScripts) {
  test(`${step}: the three readers follow the script a`, () => {
    const words = wordsOf(step);
    assert.deepEqual(initCommandOf(words), { kind: "npm-script", script: "a" });
    assert.equal(npmRunScript(words), "a");
    const setup = chainOf(step);
    assert.equal(setup.unsupported, null, setup.unsupported?.reason);
    assert.equal(setup.suites[0]?.origin, "a");
  });
}

// A step that selects another package is read by none of them.
for (const step of [
  "npm run a --workspaces",
  "npm run --workspace=pkg a",
  "npm --prefix sub run a",
  "npm -w pkg run a",
]) {
  test(`${step}: no reader takes the script of this package`, () => {
    const words = wordsOf(step);
    assert.equal(initCommandOf(words), null);
    assert.equal(npmRunScript(words), "");
    assert.match(
      chainOf(step).unsupported?.reason ?? "",
      /which selects another package/,
    );
  });
}

test("a stray word after the script is an argument of npm: only the test chain refuses it", () => {
  const words = wordsOf("npm run a extra");
  assert.deepEqual(initCommandOf(words), { kind: "npm-script", script: "a" });
  assert.equal(npmRunScript(words), "a");
  assert.match(
    chainOf("npm run a extra").unsupported?.reason ?? "",
    /passes the argument `extra` to npm without `--`/,
  );
});

test("npm start and npm test: the readers keep their own rules", () => {
  assert.deepEqual(initCommandOf(["npm", "start"]), {
    kind: "npm-script",
    script: "start",
  });
  assert.deepEqual(initCommandOf(["npm", "test"]), {
    kind: "npm-script",
    script: "test",
  });
  assert.equal(npmRunScript(["npm", "start"]), "start");
  // The start command follows no test script.
  assert.equal(npmRunScript(["npm", "test"]), "");
  assert.equal(npmRunScript(["npm", "t"]), "");
  // The test chain refuses npm start.
  assert.match(
    chainOf("npm start").unsupported?.reason ?? "",
    /runs `npm start`, and only/,
  );
});

test("a step joined with && is split before each reader looks at it", () => {
  const steps = splitSteps("npm run a && npm run b").steps;
  assert.deepEqual(
    steps.map((s) => initCommandOf(s.words)),
    [
      { kind: "npm-script", script: "a" },
      { kind: "npm-script", script: "b" },
    ],
  );
  const setup = resolveTestScript(
    new Map([
      ["test", "npm run a && npm run b"],
      ["a", "mocha a"],
      ["b", "mocha b"],
    ]),
  );
  assert.deepEqual(
    setup.suites.map((s) => s.origin),
    ["a", "b"],
  );
});

test("a pre or post script of the script that is run stops the test chain", () => {
  for (const hook of ["prea", "posta"]) {
    const setup = resolveTestScript(
      new Map([
        ["test", "npm run a"],
        ["a", "mocha"],
        [hook, "echo hi"],
      ]),
    );
    assert.equal(setup.unsupported?.code, "test_command_unsupported");
    assert.match(
      setup.unsupported.reason,
      new RegExp(`\`${hook}\` script that npm runs`),
    );
  }
});

// The options of `node` that take a value. The first rows are the ones the
// old tables disagreed on: a table that did not know `--title` read its value
// as a test file, and one that did not know `--test-reporter` did not see the
// `--test` behind it.
const nodeCases: [option: string, takesValue: boolean][] = [
  ["--require", true],
  ["-r", true],
  ["--import", true],
  ["--loader", true],
  ["--conditions", true],
  ["-C", true],
  ["--title", true],
  ["--test-reporter", true],
  ["--test-name-pattern", true],
  ["--max-old-space-size", true],
  ["--input-type", true],
  ["--env-file", true],
  ["--env-file-if-exists", true],
  ["--watch-path", true],
  ["--disable-warning", true],
  ["--watch", false],
  ["--no-warnings", false],
  ["--enable-source-maps", false],
];

for (const [option, takesValue] of nodeCases) {
  test(`node ${option} ${takesValue ? "takes" : "does not take"} the next word as its value`, () => {
    assert.equal(nodeOptionTakesValue(option), takesValue);
    // The start command: node <option> <word> app.js
    assert.equal(
      nodeEntryToken(["node", option, "word", "app.js"]),
      takesValue ? "app.js" : "word",
    );
    // The test chain: node <option> <word> --test
    assert.equal(isNodeTest([option, "word", "--test"]), takesValue);
    // The arguments of node --test: the word is a test file unless it is a
    // value.
    assert.deepEqual(
      parseNodeTestArgs(["--test", option, "word", "a.test.js"])
        .filter((a) => a.file)
        .map((a) => a.value),
      takesValue ? ["a.test.js"] : ["word", "a.test.js"],
    );
  });
}

test("a Node option with its value in both spellings reads the same way", () => {
  const items = (args: string[]) =>
    parseNodeTestArgs(args).map((a) => [a.name, a.value, a.file]);
  const want = [
    ["test", "", false],
    ["require", "x.js", false],
    ["", "a.test.js", true],
  ];
  assert.deepEqual(items(["--test", "--require", "x.js", "a.test.js"]), want);
  assert.deepEqual(items(["--test", "--require=x.js", "a.test.js"]), want);
  assert.equal(isNodeTest(["--require=x.js", "--test"]), true);
  assert.equal(isNodeTest(["--require", "x.js", "--test"]), true);
  assert.equal(nodeEntryToken(["node", "--require=x.js", "app.js"]), "app.js");
  assert.equal(
    nodeEntryToken(["node", "--require", "x.js", "app.js"]),
    "app.js",
  );
});

test("the test chain runs node --test after an option the old tables disagreed on", () => {
  for (const step of [
    "node --test-reporter spec --test test/",
    "node --title x --test test/",
  ]) {
    const setup = resolveTestScript(new Map([["test", step]]));
    assert.equal(setup.unsupported, null, setup.unsupported?.reason);
    assert.equal(setup.suites[0]?.runner, "node:test", step);
  }
});

// Hostile input: each reader goes over a script once, so a script of 100,000
// characters and a script of nested quotes answer within a second.
const hostile: [name: string, text: string][] = [
  ["100,000 characters of one word", "a".repeat(100_000)],
  ["100,000 characters of steps", "npm run a && ".repeat(8_000) + "true"],
  [
    "100,000 characters of options",
    "npm " + "--silent ".repeat(11_000) + "run a",
  ],
  ["nested quotes", "\"'\"'".repeat(25_000)],
  ["quotes inside quotes", "'\"'\"".repeat(25_000)],
  ["an unterminated quote", "npm run '" + "x".repeat(100_000)],
  ["100,000 backslashes", "\\".repeat(100_000)],
  ["Node options without end", "node " + "--require ".repeat(10_000)],
];

function within(what: string, limitMs: number, fn: () => void): void {
  const start = performance.now();
  fn();
  const took = performance.now() - start;
  assert.ok(took < limitMs, `${what} took ${String(Math.round(took))} ms`);
}

for (const [name, text] of hostile) {
  test(`hostile script, ${name}: every reader answers within a second`, () => {
    within("the Init services", 1000, () => {
      for (const s of splitSteps(text).steps) initCommandOf(s.words);
    });
    within("the test chain", 1000, () => {
      resolveTestScript(new Map([["test", text]]));
    });
    within("the start command", 1000, () => {
      const words = text.split(" ");
      npmRunScript(words);
      nodeEntryToken(words);
      parseStartScript(text, { scripts: new Map(), resolve: () => "" });
    });
    within("the arguments of node --test", 1000, () => {
      parseNodeTestArgs(text.split(" "));
    });
  });
}
