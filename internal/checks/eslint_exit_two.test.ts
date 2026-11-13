// The list of ESLint's messages for exit code 2 (spec 18, ticket 08), against
// the stderr of real ESLint 8.57.1, 9.39.5 and 10.13.0 in testdata/eslint. The
// whole Run's answer to each cause is in cli/lint_existing_exit_two.test.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  classifyESLintExit2,
  isVersionLine,
  messageLines,
} from "./eslint_exit_two.ts";

const dir = join(import.meta.dirname, "testdata", "eslint");
const samples = readdirSync(dir)
  .filter((f) => f.includes("-stderr-"))
  .map((f) => {
    const [version = "", name = ""] = f.replace(/\.txt$/, "").split("-stderr-");
    return { version, name, stderr: readFileSync(join(dir, f), "utf8") };
  });

const cause = (name: string): string => {
  if (name === "no-files-found" || name === "all-files-ignored") {
    return "no_files";
  }
  return name === "rule-throws" ? "crashed" : "config";
};

test("every recorded stderr of ESLint 8, 9 and 10 has the cause of its case", () => {
  assert.ok(samples.length >= 25, `${String(samples.length)} samples`);
  for (const s of samples) {
    assert.equal(
      classifyESLintExit2(s.stderr).cause,
      cause(s.name),
      `${s.version} ${s.name}`,
    );
  }
});

test("the first message line is not the banner and not the version line", () => {
  for (const s of samples) {
    const first = messageLines(s.stderr)[0] ?? "";
    assert.ok(first !== "", `${s.version} ${s.name}`);
    assert.ok(!first.startsWith("Oops!"), `${s.version} ${s.name}`);
    assert.ok(!isVersionLine(first), `${s.version} ${s.name}: ${first}`);
  }
});

test("a crash names the rule and the file without the line number", () => {
  const stderr = samples.find(
    (s) => s.version === "9.39.5" && s.name === "rule-throws",
  )?.stderr;
  assert.deepEqual(classifyESLintExit2(stderr ?? ""), {
    cause: "crashed",
    rule: "acme/no-boom",
    file: "/work/src/index.js",
  });
});

test("a crash without a rule line has no rule", () => {
  assert.deepEqual(
    classifyESLintExit2(
      "Error: x\nOccurred while linting /work/a.js:12\n    at y (z.js:1:1)\n",
    ),
    { cause: "crashed", rule: "", file: "/work/a.js" },
  );
});

test("a text that no entry of the list matches is unrecognized", () => {
  for (const stderr of [
    "",
    "\nOops! Something went wrong! :(\n\nESLint: 9.39.5\n\n",
    "something odd happened\n",
    "Error: Cannot read properties of undefined (reading 'x')\n    at lint (/work/node_modules/eslint/lib/linter.js:1:1)\n",
    // A version line is no message, and a line that only looks like one is.
    "ESLint: 9.39.5\nESLint: one more thing\n",
  ]) {
    assert.deepEqual(
      classifyESLintExit2(stderr),
      { cause: "unrecognized" },
      JSON.stringify(stderr),
    );
  }
});

test("a thrown error counts as the configuration only when its stack is in the configuration file", () => {
  const throwing = (file: string): string =>
    `Oops!\n\nESLint: 10.13.0\n\nError: nope\n    at file://${file}:1:7\n    at ModuleJob.run (node:internal/modules/esm/module_job:1:1)\n`;
  assert.equal(
    classifyESLintExit2(throwing("/work/eslint.config.mjs")).cause,
    "config",
  );
  assert.equal(
    classifyESLintExit2(throwing("/work/.eslintrc.js")).cause,
    "config",
  );
  assert.equal(
    classifyESLintExit2(throwing("/work/src/index.js")).cause,
    "unrecognized",
  );
});

test("the version line is ESLint: and one word", () => {
  assert.ok(isVersionLine("ESLint: 10.0.0-beta.1"));
  assert.ok(!isVersionLine("ESLint: this is a message"));
  assert.ok(!isVersionLine("ESLint 9.39.5"));
});
