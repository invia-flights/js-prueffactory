// Seam A without Docker: a test script that is hostile in length (many brace
// groups, many steps) ends neither list-checks nor a Run (spec 15, G4). The
// brace groups of a test file pattern stop at 1,024 patterns with the
// Limitation `test_file_patterns_too_complex`; a script of more than 200
// steps is unsupported.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { ListJSON } from "./listchecks.testutil.ts";
import { call } from "./cli.testutil.ts";
import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const tooComplexText =
  "the test file patterns of a test script expand to more than 1,024 patterns and were not used to find test files";

function scriptProject(t: TestContext, script: string): string {
  return projectWith(t, {
    "package.json": JSON.stringify({ name: "demo", scripts: { test: script } }),
    "test/a.js": "",
  });
}

function groups(n: number): string {
  return "{a,b}".repeat(n);
}

// contextOf is the Context of the root package, not the project Context.
function contextOf(l: ListJSON) {
  const c = l.contexts.find((x) => x.kind === "package" && x.path === ".");
  assert.ok(c, "no Context for the root package");
  return c;
}

test("list-checks ends with exit 0 on 18 brace groups, lists the Suite and names the Limitation", async (t) => {
  const dir = scriptProject(t, "mocha " + groups(18));

  const r = await call(noDocker(t), "list-checks", dir, "--format", "json");

  assert.equal(r.code, 0, r.stderr);
  const c = contextOf(JSON.parse(r.stdout) as ListJSON);
  assert.equal(c.tests?.unsupported, null);
  assert.deepEqual(
    c.tests.suites.map((s) => s.runner),
    ["mocha"],
  );
  assert.deepEqual(c.limitations, [
    { reason_code: "test_file_patterns_too_complex", message: tooComplexText },
  ]);
});

test("list-checks shows the Limitation in the Markdown table of Contexts", async (t) => {
  const dir = scriptProject(t, "mocha " + groups(18));

  const r = await call(noDocker(t), "list-checks", dir);

  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("`test_file_patterns_too_complex`"), r.stdout);
  assert.ok(r.stdout.includes(tooComplexText), r.stdout);
});

test("ten brace groups of two (1,024 patterns) are no Limitation", async (t) => {
  const l = await listChecksJSON(
    t,
    scriptProject(t, "mocha " + groups(10)),
    "--format",
    "json",
  );

  assert.deepEqual(contextOf(l).limitations, []);
});

test("eleven brace groups of two (2,048 patterns) are the Limitation", async (t) => {
  const l = await listChecksJSON(
    t,
    scriptProject(t, "mocha " + groups(11)),
    "--format",
    "json",
  );

  assert.deepEqual(
    contextOf(l).limitations.map((x) => x.reason_code),
    ["test_file_patterns_too_complex"],
  );
});

test("a node --test script with too many brace groups is the Limitation too", async (t) => {
  const l = await listChecksJSON(
    t,
    scriptProject(t, "node --test " + groups(18)),
    "--format",
    "json",
  );

  assert.deepEqual(
    contextOf(l).limitations.map((x) => x.reason_code),
    ["test_file_patterns_too_complex"],
  );
  assert.deepEqual(
    contextOf(l).tests?.suites.map((s) => s.runner),
    ["node:test"],
  );
});

test("a Run puts the Limitation of the test file patterns into the Report", async (t) => {
  const dir = scriptProject(t, "mocha " + groups(18));

  const r = await standInRun(t, ["test", dir, "--only", "quality.size"], {});

  assert.equal(r.code, 0, r.stderr);
  const ls = r.report.limitations.filter(
    (l) => l.reason_code === "test_file_patterns_too_complex",
  );
  assert.equal(ls.length, 1, JSON.stringify(r.report.limitations));
  assert.equal(ls[0]?.message, tooComplexText);
  assert.equal(ls[0].path, "package.json");
  assert.equal(ls[0].check_id, null);
});

function steps(n: number): string {
  return Array.from({ length: n }, () => "eslint .").join(" && ") + " && mocha";
}

test("a test script of 8,000 steps ends list-checks within seconds with tests.existing unsupported", async (t) => {
  const dir = scriptProject(t, steps(8000));
  const started = Date.now();

  const r = await call(noDocker(t), "list-checks", dir, "--format", "json");

  assert.equal(r.code, 0, r.stderr);
  assert.ok(
    Date.now() - started < 10_000,
    "took " + String(Date.now() - started),
  );
  const l = JSON.parse(r.stdout) as ListJSON;
  assert.deepEqual(contextOf(l).tests?.unsupported, {
    code: "test_command_unsupported",
    reason: "the test script has more than 200 steps",
  });
  const row = l.checks.find((c) => c.id === "tests.existing");
  const a = row?.applicability.find((x) => x.kind === "package");
  // list-checks shows an unsupported test setup as the status of a Check that
  // applies, with the code and reason the Run reports for tests.existing.
  assert.equal(a?.applicability, "applicable");
  assert.equal(a.status, "unsupported");
  assert.equal(a.reason_code, "test_command_unsupported");
  assert.equal(a.reason, "the test script has more than 200 steps");
});

test("200 steps are accepted and 201 are not", async (t) => {
  // 199 lint steps and one runner step are 200; one more lint step is 201.
  const at200 = Array.from({ length: 199 }, () => "eslint .").concat("mocha");
  const at201 = ["eslint ."].concat(at200);

  const ok = await listChecksJSON(
    t,
    scriptProject(t, at200.join(" && ")),
    "--format",
    "json",
  );
  const over = await listChecksJSON(
    t,
    scriptProject(t, at201.join(" && ")),
    "--format",
    "json",
  );

  assert.equal(contextOf(ok).tests?.unsupported, null);
  assert.equal(contextOf(ok).tests?.suites.length, 1);
  assert.equal(
    contextOf(over).tests?.unsupported?.reason,
    "the test script has more than 200 steps",
  );
});
