// js/file-list-tool.js executed on the host with the toolset's ESLint and
// type-coverage at the pinned versions, no Docker (spec 15, ticket 16): a tool
// that the helper starts with the names of a file as its arguments answers as
// it does when a shell passes the same names. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { writeFiles, tempDir } from "../testkit/fs.testutil.ts";
import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";

const files = {
  "a.js": "var x = 1;\nfunction f(a) { return a; }\nmodule.exports = f(x);\n",
  // A name that would read as an option without its prefix.
  "-x.js": "var y = 2;\n",
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      allowJs: true,
      checkJs: true,
      noEmit: true,
      strict: true,
      types: [],
    },
    files: ["a.js", "-x.js"],
  }),
  "eslint.config.mjs":
    'export default [{ files: ["**/*.js"], rules: { "no-var": "warn" } }];\n',
};

/** direct runs the tool with the names on its command line, as a shell does. */
function direct(root: string, tool: string, args: string[]): string {
  const run = spawnSync(process.execPath, [tool, ...args], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test("ESLint started with the names of a file reports the files as it does with them on its command line", (t) => {
  const root = tempDir(t, "jspf-listtool-");
  writeFiles(root, files);
  const eslint = join(toolsetModules(), "eslint", "bin", "eslint.js");
  const leading = [
    "--no-config-lookup",
    "--config",
    "eslint.config.mjs",
    "--format",
    "json",
    "--",
  ];

  const answer = runHelper(t, "file-list-tool.js", '["./a.js","./-x.js"]', {
    args: [eslint, ...leading],
    cwd: root,
  });

  assert.equal(answer.status, 0, answer.stderr);
  const got = answer.stdout.toString("utf8");
  assert.equal(got, direct(root, eslint, [...leading, "./a.js", "./-x.js"]));
  const results = JSON.parse(got) as {
    filePath: string;
    messages: unknown[];
  }[];
  assert.deepEqual(
    results.map((r) => [r.filePath.slice(root.length + 1), r.messages.length]),
    [
      ["-x.js", 1],
      ["a.js", 1],
    ],
  );
});

test("type-coverage started with the names of a file counts the files as it does with them on its command line", (t) => {
  const root = tempDir(t, "jspf-listtool-");
  writeFiles(root, files);
  const coverage = join(
    toolsetModules(),
    "type-coverage",
    "bin",
    "type-coverage",
  );
  const leading = [
    "-p",
    "tsconfig.json",
    "--strict",
    "--ignore-catch",
    "--json-output",
    "--not-only-in-cwd",
    "--",
  ];

  const answer = runHelper(t, "file-list-tool.js", '["a.js","-x.js"]', {
    args: [coverage, ...leading],
    cwd: root,
  });

  assert.equal(answer.status, 0, answer.stderr);
  const got = answer.stdout.toString("utf8");
  assert.equal(got, direct(root, coverage, [...leading, "a.js", "-x.js"]));
  const doc = JSON.parse(got) as { correctCount: number; totalCount: number };
  assert.ok(doc.totalCount > 0 && doc.correctCount < doc.totalCount);
});

test("a list that is not a list of file names stops the helper before it starts the tool", (t) => {
  const answer = runHelper(t, "file-list-tool.js", '{"files":[]}', {
    args: ["/nonexistent/tool.js"],
  });

  assert.equal(answer.status, 2);
  assert.match(answer.stderr, /is not a list of file names/);
});
