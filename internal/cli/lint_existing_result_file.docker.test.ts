// Seam A with a real Docker daemon and the public npm registry, for the result
// file of lint.existing's ESLint (spec 18, finding L2): the real ESLint runs on
// eslint-config-prints, whose flat configuration prints a line to stdout while
// ESLint loads it. Before, that line made ESLint's stdout no JSON and the Check
// ended tool_error with no Finding. The fast test of the same behaviour, with
// the stand-in docker, is lint_existing_result_file.test.ts.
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

test("a line that the ESLint configuration prints on stdout does not hide the lint results: the error is a Gate and the line is in the command log", async (t) => {
  const original = copyProject(t, "eslint-config-prints");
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
  const fs = findingsOf(s, "lint.existing");
  assert.deepEqual(
    fs.map((f) => [f.rule_id, f.locations[0]?.path, f.gate]),
    [["no-unused-vars", "src/index.js", true]],
  );
  const log = artifactOf(s, exec, "eslint.log");
  assert.ok(log, JSON.stringify(s.artifacts));
  assert.ok(
    readFileSync(join(r.reportDir, log.path), "utf8").includes(
      "loading config",
    ),
    "what the configuration printed is in the command log",
  );
  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});
