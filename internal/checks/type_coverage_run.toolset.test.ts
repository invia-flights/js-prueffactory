// js/type-coverage-run.js executed on the host with the toolset's type-coverage
// at the pinned version, no Docker (spec 20, ticket 05): the comments
// `type-coverage:ignore-line` and `type-coverage:ignore-next-line` do not change
// what the tool measures, and the tool's own options and output stay as they
// are. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { type Cleanup, tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";

const tsconfig = JSON.stringify({
  compilerOptions: {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    strict: true,
    types: [],
  },
  files: ["a.js"],
});

// Six functions whose parameter has no type: under strict mode every one is an
// identifier of type any.
const numbers = [1, 2, 3, 4, 5, 6];
const plainSource = numbers
  .map((n) => `function f${String(n)}(a) { return a; }\n`)
  .join("");
// The same file with the comments type-coverage honours: three before the line
// and three at the end of it.
const commentedSource = numbers
  .map((n) =>
    n <= 3
      ? `// type-coverage:ignore-next-line\nfunction f${String(n)}(a) { return a; }\n`
      : `function f${String(n)}(a) { return a; } // type-coverage:ignore-line\n`,
  )
  .join("");

const leading = [
  "-p",
  "tsconfig.json",
  "--strict",
  "--ignore-catch",
  "--json-output",
  "--not-only-in-cwd",
  "--",
];

interface Counts {
  correctCount: number;
  totalCount: number;
  percent: number;
}

function coverageBin(): string {
  return join(toolsetModules(), "type-coverage", "bin", "type-coverage");
}

function measure(t: Cleanup, source: string, helper: string): Counts {
  const root = tempDir(t, "jspf-tcrun-");
  writeFiles(root, { "a.js": source, "tsconfig.json": tsconfig });
  const answer = runHelper(t, helper, '["a.js"]', {
    args: [coverageBin(), ...leading],
    cwd: root,
  });
  assert.equal(answer.status, 0, answer.stderr);
  return JSON.parse(answer.stdout.toString("utf8")) as Counts;
}

test("type-coverage measures a file with ignore comments as it measures the same file without them", (t) => {
  const plain = measure(t, plainSource, "type-coverage-run.js");
  const commented = measure(t, commentedSource, "type-coverage-run.js");

  assert.ok(
    plain.totalCount > 0 && plain.correctCount < plain.totalCount,
    "the plain file has identifiers of type any",
  );
  assert.deepEqual(commented, plain);
});

test("without the helper the pinned type-coverage honours the comments, which is why the helper exists", (t) => {
  const plain = measure(t, plainSource, "file-list-tool.js");
  const commented = measure(t, commentedSource, "file-list-tool.js");

  assert.ok(
    commented.percent > plain.percent,
    `plain ${String(plain.percent)} %, commented ${String(commented.percent)} %: a bump of type-coverage changed this, so check whether the helper is still needed`,
  );
});

test("a type-coverage whose core cannot be found stops the helper with a message and does not measure", (t) => {
  const root = tempDir(t, "jspf-tcrun-");
  writeFiles(root, {
    "node_modules/type-coverage/bin/type-coverage":
      'console.log("measured anyway");\n',
  });

  const answer = runHelper(t, "type-coverage-run.js", '["a.js"]', {
    args: [join(root, "node_modules", "type-coverage", "bin", "type-coverage")],
  });

  assert.equal(answer.status, 2);
  assert.equal(answer.stdout.toString("utf8"), "");
  assert.match(answer.stderr, /type-coverage-run: .*ignore comments/);
});
