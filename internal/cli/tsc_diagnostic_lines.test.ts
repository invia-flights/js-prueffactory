// Seam A with the stand-in docker (spec checks-find-what-they-say, ticket 15,
// finding Q9): which lines of tsc's output are diagnostics. A line is a new
// diagnostic when it holds the position and code form that tsc prints
// (`path(line,column): error TSnnnn: message`), wherever the path starts, and
// every other line continues the message before it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { findingsOf, lintReport } from "./lint.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { execution } from "./tool_failures.testutil.ts";

const typesJavascript = "types.javascript";

async function runTsc(t: TestContext, stdout: string) {
  const original = copyProject(t, "typed-js-handlers");
  writeFiles(original, {
    " lib/a.js": "module.exports = function (x) { return x; };\n",
  });
  const r = await standInRun(t, ["test", original, "--only", typesJavascript], {
    containers: [{ match: { cmd: "typescript7/bin/tsc" }, exit: 2, stdout }],
  });
  return { r, s: lintReport(r) };
}

void test("a diagnostic for a file whose name starts with a space is a diagnostic of its own, not the end of the message before it", async (t) => {
  const { r, s } = await runTsc(
    t,
    [
      "src/handler.js(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      " lib/a.js(1,29): error TS7006: Parameter 'x' implicitly has an 'any' type.",
      "",
    ].join("\n"),
  );

  const e = execution(r, typesJavascript);
  assert.equal(e.status, "completed", e.reason ?? "");
  const found = findingsOf(s, typesJavascript).map((f) => [
    f.rule_id,
    f.locations[0]?.path,
    f.message,
  ]);
  assert.deepEqual(found.sort(), [
    [
      "TS2322",
      "src/handler.js",
      "tsc reports warning TS2322: Type 'string' is not assignable to type 'number'.",
    ],
    [
      "TS7006",
      " lib/a.js",
      "tsc reports warning TS7006: Parameter 'x' implicitly has an 'any' type.",
    ],
  ]);
});

void test("an indented continuation line stays part of its message, also when it holds a colon and a number", async (t) => {
  const { s } = await runTsc(
    t,
    [
      "src/handler.js(1,7): error TS2322: Type 'A' is not assignable to type 'B'.",
      "  Types of property 'x' are incompatible.",
      "    Type 'string' is not assignable to type 'number'.",
      "  See handler.js:12:3 for the declaration",
      "\tdeclared at lib/a.js:4: error 5",
      "",
    ].join("\n"),
  );

  const found = findingsOf(s, typesJavascript);
  assert.equal(found.length, 1);
  assert.equal(
    found[0]?.message,
    [
      "tsc reports warning TS2322: Type 'A' is not assignable to type 'B'.",
      "Types of property 'x' are incompatible.",
      "Type 'string' is not assignable to type 'number'.",
      "See handler.js:12:3 for the declaration",
      "declared at lib/a.js:4: error 5",
    ].join(" "),
  );
});
