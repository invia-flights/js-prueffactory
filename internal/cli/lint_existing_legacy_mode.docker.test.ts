// Seam A with a real Docker daemon and the public npm registry, for ESLint's
// legacy mode in lint.existing (spec 18, finding L3): the real ESLint 9 runs on
// eslint-legacy-mode, which has a legacy .eslintrc.json and
// ESLINT_USE_FLAT_CONFIG=false in its lint script. Before, the container got no
// variable, ESLint found no flat config and the Run had the Gate
// eslint-legacy-config for a setup that ESLint 9 supports. The project
// eslint-legacy, with ESLint 10 and only a legacy config, keeps its Gate in
// lint_existing.docker.test.ts. The fast tests of the same behaviour, with the
// stand-in docker, are lint_existing_legacy_mode.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

test("ESLint 9 with a legacy config and the variable in the lint script is linted in legacy mode: the error is the Gate, not eslint-legacy-config, and the lint record names the setting", async (t) => {
  const original = copyProject(t, "eslint-legacy-mode");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", "lint.existing"]);

  assert.equal(r.code, 1, `exit 1 for the Gate\n${r.stderr}`);
  const s = lintReport(r);
  const exec = oneExecution(s, "lint.existing");
  assert.deepEqual(
    [exec.status, exec.outcome, exec.gate],
    ["completed", "failed", 1],
    exec.reason ?? "",
  );
  assert.equal(exec.tool?.name, "eslint");
  assert.ok(exec.tool.version?.startsWith("9."), String(exec.tool.version));
  const fs = findingsOf(s, "lint.existing");
  assert.deepEqual(
    fs.map((f) => [f.rule_id, f.locations[0]?.path, f.gate]),
    [["no-unused-vars", "src/index.js", true]],
  );
  const linters = artifactOf(s, exec, "linters.json");
  assert.ok(linters, JSON.stringify(s.artifacts));
  assert.match(
    readFileSync(join(r.reportDir, linters.path), "utf8"),
    /ESLINT_USE_FLAT_CONFIG=false/,
  );
  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});
