// Seam A without Docker: list-checks names the prerequisites a Selection runs
// although nobody selected them (spec 22, finding E12), and a Run of the same
// Selection runs exactly those. `--only quality.size` runs `npm ci`, because
// the Check needs the installed packages; the user sees that cost before the
// Run.
import assert from "node:assert/strict";
import { test } from "node:test";

import { call } from "./cli.testutil.ts";
import {
  listChecksJSON,
  projectWith,
  testdataProject,
} from "./listchecks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const demo = {
  "package.json": '{"name":"demo"}\n',
  "index.js": "module.exports = 1;\n",
};

test("list-checks --only quality.size names package.install as a prerequisite, in JSON", async (t) => {
  // clean-mocha has tests, so the install ends with the probe of its test files,
  // which quality.size waits for.
  const dir = testdataProject("clean-mocha");

  const l = await listChecksJSON(
    t,
    dir,
    "--only",
    "quality.size",
    "--format",
    "json",
  );

  assert.deepEqual(l.prerequisites, ["package.install"]);
});

test("list-checks --only quality.size names package.install in a line under the table, in Markdown", async (t) => {
  // clean-mocha has tests, so the install ends with the probe of its test files,
  // which quality.size waits for.
  const dir = testdataProject("clean-mocha");

  const r = await call(
    noDocker(t),
    "list-checks",
    dir,
    "--only",
    "quality.size",
  );

  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split("\n");
  const line = lines.find((l) => l.startsWith("Prerequisites"));
  assert.ok(line, r.stdout);
  assert.equal(
    line,
    "Prerequisites that run although they are not selected: `package.install`.",
  );
  // The line stands under the table of Checks, before the Contexts.
  const at = lines.indexOf(line);
  assert.ok(at > 0 && lines[at - 1] === "" && lines[at + 1] === "");
  assert.ok(
    lines[at - 2]?.startsWith("| `"),
    "the line stands under the table",
  );
  assert.ok(at < lines.indexOf("Contexts:"), "the line stands before Contexts");
});

test("list-checks without --only lists no prerequisite, because every Check is selected", async (t) => {
  const dir = projectWith(t, demo);

  const l = await listChecksJSON(t, dir, "--format", "json");
  const r = await call(noDocker(t), "list-checks", dir);

  assert.deepEqual(l.prerequisites, []);
  assert.ok(!r.stdout.includes("Prerequisites"), r.stdout);
});

test("a Selection whose Checks need no prerequisite prints no line and an empty list", async (t) => {
  const dir = projectWith(t, demo);

  const l = await listChecksJSON(
    t,
    dir,
    "--only",
    "syntax.parse",
    "--format",
    "json",
  );
  const r = await call(
    noDocker(t),
    "list-checks",
    dir,
    "--only",
    "syntax.parse",
  );

  assert.deepEqual(l.prerequisites, []);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes("Prerequisites"), r.stdout);
});

test("the secret scan is not listed: every Run performs it", async (t) => {
  const dir = projectWith(t, demo);

  const l = await listChecksJSON(
    t,
    dir,
    "--only",
    "package.manifest",
    "--format",
    "json",
  );

  assert.deepEqual(l.prerequisites, []);
});

test("a prerequisite is listed once, however many package Contexts run it", async (t) => {
  const dir = projectWith(t, {
    ...demo,
    "api/package.json": '{"name":"api"}\n',
    "api/index.js": "module.exports = 2;\n",
  });

  const l = await listChecksJSON(
    t,
    dir,
    "--only",
    "deps.tree",
    "--format",
    "json",
  );

  assert.deepEqual(l.prerequisites, ["package.install"]);
});

test("a Check that is selected is not listed as a prerequisite", async (t) => {
  const dir = projectWith(t, demo);

  const l = await listChecksJSON(
    t,
    dir,
    "--only",
    "quality.size,package.install",
    "--format",
    "json",
  );

  assert.deepEqual(l.prerequisites, []);
});

test("the Run of the same Selection starts the install container and reports the install as a prerequisite, as list-checks said", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const listed = await listChecksJSON(
    t,
    original,
    "--only",
    "quality.size",
    "--format",
    "json",
  );
  assert.deepEqual(listed.prerequisites, ["package.install"]);

  const r = await standInRun(t, ["test", original, "--only", "quality.size"]);

  assert.equal(r.code, 0, r.stderr);
  const prefix = `jspf-${r.runID}-`;
  const names = r.docker
    .created()
    .containers.map((n) => (n.startsWith(prefix) ? n.slice(prefix.length) : n));
  assert.ok(
    names.some((n) => n.startsWith("install-")),
    names.join(" "),
  );
  assert.deepEqual(
    r.report.selection.prerequisites_run.filter(
      (id) => id !== "security.secrets",
    ),
    listed.prerequisites,
  );
});
