// Seam A with a real Docker daemon and the public npm registry, for
// lint.existing on the layouts that projects have (spec 23, L15; ticket 17):
// both linters in one package, an ESLint configuration in the parent folder of
// the package, and the `eslintConfig` field of package.json. The real linter
// decides each result. The layouts where the tool's own mapping decides, a
// linter that is not installed and an ESLint that fails, are tested without
// Docker in lint_existing_layouts.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  artifactOf,
  findingsOf,
  lintReport,
  oneExecution,
} from "./lint.testutil.ts";
import {
  assertNothingLeft,
  copyProject,
  realRun,
  treeFingerprint,
} from "./realrun.testutil.ts";
import type { Finding } from "./suites.testutil.ts";

// place is a Finding's file, line and column.
const place = (f: Finding): string =>
  `${f.locations[0]?.path ?? ""}:${String(f.locations[0]?.start?.line)}:${String(f.locations[0]?.start?.column)}`;

test("lint.existing runs ESLint and Biome of one package, and each Finding carries the name of its own tool", async (t) => {
  const original = copyProject(t, "eslint-and-biome");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", "lint.existing"]);

  assert.equal(r.code, 1, `exit 1 for the two Gates\n${r.stderr}`);
  const s = lintReport(r);
  const exec = oneExecution(s, "lint.existing");
  assert.deepEqual(
    [exec.status, exec.outcome, exec.gate],
    ["completed", "failed", 2],
  );
  // The two commands are one execution's command, ESLint first.
  assert.equal(
    exec.command.join(" "),
    "node node_modules/eslint/bin/eslint.js --format json --output-file /jspf-lint/eslint.json . && node node_modules/@biomejs/biome/bin/biome lint --reporter=json .",
  );
  assert.equal(exec.tool?.name, "eslint");
  const linters = artifactOf(s, exec, "linters.json");
  assert.ok(linters, JSON.stringify(s.artifacts));

  const findings = findingsOf(s, "lint.existing");
  assert.deepEqual(
    findings
      .map((f) => [f.evidence[0]?.origin, f.rule_id, place(f), f.gate])
      .sort(),
    [
      ["biome", "lint/suspicious/noDebugger", "src/biome-only.js:2:3", true],
      ["eslint", "no-unused-vars", "src/eslint-only.js:1:7", true],
    ],
  );
  assert.equal(s.summary.gates, 2);
  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});

test("lint.existing in a package without a configuration of its own uses the ESLint configuration in the project root", async (t) => {
  const original = copyProject(t, "eslint-parent-config");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", "lint.existing"]);

  assert.equal(r.code, 1, `exit 1 for the Gate\n${r.stderr}`);
  const s = lintReport(r);
  // The root package has no linter of its own: the one execution is the
  // package app.
  const exec = oneExecution(s, "lint.existing");
  assert.deepEqual(
    [exec.status, exec.outcome, exec.gate],
    ["completed", "failed", 1],
  );
  assert.equal(exec.tool?.name, "eslint");
  assert.ok(exec.tool.version?.startsWith("9."), JSON.stringify(exec.tool));
  const findings = findingsOf(s, "lint.existing");
  assert.deepEqual(
    findings.map((f) => [f.evidence[0]?.origin, f.rule_id, place(f), f.gate]),
    [["eslint", "no-unused-vars", "app/src/index.js:1:7", true]],
    "the rule of the parent folder's configuration found the unused variable",
  );
  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});

test("lint.existing uses the eslintConfig field of package.json when the package has no configuration file", async (t) => {
  const original = copyProject(t, "eslint-config-in-package-json");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", "lint.existing"]);

  assert.equal(r.code, 1, `exit 1 for the Gate\n${r.stderr}`);
  const s = lintReport(r);
  const exec = oneExecution(s, "lint.existing");
  assert.deepEqual(
    [exec.status, exec.outcome, exec.gate],
    ["completed", "failed", 1],
  );
  assert.equal(exec.tool?.name, "eslint");
  assert.ok(
    exec.tool.version?.startsWith("8."),
    `tool ${JSON.stringify(exec.tool)}, want the project's own ESLint 8, which reads eslintConfig`,
  );
  const findings = findingsOf(s, "lint.existing");
  assert.deepEqual(
    findings.map((f) => [f.evidence[0]?.origin, f.rule_id, place(f), f.gate]),
    [["eslint", "no-unused-vars", "src/index.js:1:7", true]],
    "the rule of the eslintConfig field found the unused variable",
  );
  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});
