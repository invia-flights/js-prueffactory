// Seam A without Docker (spec 22, ticket 18; finding G8): the reason of a test
// script that the tool refuses names the refused step and not the whole
// script, it survives a backtick, a pipe and a line break in both formats of
// list-checks, a script of 10,000 characters gives a reason of bounded length
// whose quoted step is shortened with "..." inside its code span, and a Run on the same project reports the
// same reason for tests.existing.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { call } from "./cli.testutil.ts";
import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

// onlyRunners is the end of every reason of a refused test command.
const onlyRunners =
  "js-prueffactory runs only `mocha …` and `node … --test …`, and chains of them and of npm scripts that hold them joined with `&&`";

function demo(test: string): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "demo", scripts: { test } }),
  };
}

/** jsonReason is the reason of tests.unsupported in `list-checks --format json`. */
async function jsonReason(t: TestContext, dir: string): Promise<string> {
  const l = await listChecksJSON(t, dir, "--format", "json");
  const tests = l.contexts.find((c) => c.tests !== null)?.tests;
  assert.equal(tests?.unsupported?.code, "test_command_unsupported");
  return tests.unsupported.reason;
}

/** markdownRows are the lines of `list-checks` (Markdown) that show unsupported tests. */
async function markdownRows(t: TestContext, dir: string): Promise<string[]> {
  const r = await call(noDocker(t), "list-checks", dir);
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.split("\n").filter((l) => l.includes("unsupported - "));
}

const cases: {
  name: string;
  script: string;
  reason: string;
  markdown: string;
}[] = [
  {
    name: "a backtick",
    script: "mocha && echo `date` && mocha test/",
    reason:
      "the step `` echo `date` `` of the test script uses shell syntax (`` ` ``)",
    markdown:
      "the step `` echo `date` `` of the test script uses shell syntax (`` ` ``)",
  },
  {
    name: "a pipe",
    script: "mocha && mocha test/ | tee out.log",
    reason:
      "the step `mocha test/ | tee out.log` of the test script uses shell syntax (|)",
    markdown:
      "the step `mocha test/ \\| tee out.log` of the test script uses shell syntax (\\|)",
  },
  {
    name: "a line break",
    script: "mocha && echo a\necho b",
    reason:
      "the step `echo a echo b` of the test script uses shell syntax (a line break)",
    markdown:
      "the step `echo a echo b` of the test script uses shell syntax (a line break)",
  },
  {
    name: "a step that is no runner",
    script: "mocha && echo `x` && jest",
    reason:
      "the step `` echo `x` `` of the test script uses shell syntax (`` ` ``)",
    markdown:
      "the step `` echo `x` `` of the test script uses shell syntax (`` ` ``)",
  },
];

for (const c of cases) {
  test(`list-checks names the refused step alone in both formats: ${c.name}`, async (t) => {
    const dir = projectWith(t, demo(c.script));
    assert.equal(
      await jsonReason(t, dir),
      `${c.reason} and is not run through a shell; ${onlyRunners}`,
    );
    const rows = await markdownRows(t, dir);
    assert.ok(rows.length > 0, "no row shows the reason");
    for (const row of rows) {
      assert.ok(
        row.includes(
          `unsupported - ${c.markdown} and is not run through a shell; js-prueffactory runs only \`mocha …\` and \`node … --test …\``,
        ),
        row,
      );
    }
  });
}

test("a runner step that is refused is named with the script it stands in", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      name: "demo",
      scripts: {
        test: "mocha && npm run extra",
        extra: "tsc --build && mocha test/",
      },
    }),
  });
  const reason = await jsonReason(t, dir);
  assert.ok(
    reason.startsWith("the step `tsc --build` of the npm script `extra` "),
    reason,
  );
  assert.ok(!reason.includes("mocha test/"), reason);
});

test("a script of 10,000 characters gives a reason of bounded length and shortens the step with ... inside its code span", async (t) => {
  const step = "echo " + "word ".repeat(2000) + "end | tee out";
  const dir = projectWith(t, demo(`mocha && ${step} && mocha`));
  const reason = await jsonReason(t, dir);
  assert.ok(reason.length < 700, `${String(reason.length)} characters`);
  assert.ok(
    reason.startsWith("the step `echo word word word"),
    reason.slice(0, 80),
  );
  assert.match(reason, /\.\.\.` of the test script uses shell syntax \(\|\)/);
  const rows = await markdownRows(t, dir);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.ok(row.length < 1200, `${String(row.length)} characters`);
    assert.match(row, /\.\.\.` of the test script uses shell syntax/);
  }
});

test("a step of one long word is shortened with ... inside its code span", async (t) => {
  const dir = projectWith(t, demo(`mocha && ${"x".repeat(10_000)} | tee`));
  const reason = await jsonReason(t, dir);
  assert.ok(reason.length < 700, `${String(reason.length)} characters`);
  assert.ok(!reason.includes("x".repeat(300)), reason.slice(0, 80));
  assert.ok(reason.startsWith("the step `xxxxxxxxxx"), reason.slice(0, 80));
  assert.match(reason, /x\.\.\.` of the test script uses shell syntax \(\|\)/);
});

test("a Run reports the same reason for tests.existing as list-checks", async (t) => {
  const dir = projectWith(t, demo("mocha && echo `date` && mocha test/"));
  const listed = await jsonReason(t, dir);
  const r = await standInRun(t, ["test", dir, "--only", "tests.existing"]);
  assert.notEqual(r.reportDir, "", r.stderr);
  assert.equal(reasonOf(r, "tests.existing"), listed);
});
