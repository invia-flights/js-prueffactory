// The test project `templated-yaml` through the real program and a real Docker
// daemon (spec 19, ticket 27, finding P16). artifacts.structured is native, so
// this is the confirmation that the Run around it ends as the fast test of
// templated_yaml.test.ts says: one Gate (the error on a line without a
// marker), the templated files as warnings, and the chart's templates folder
// skipped.
import assert from "node:assert/strict";
import { test } from "node:test";

import { byPath, findingsIn, parseReport } from "./parse.testutil.ts";
import {
  assertNothingLeft,
  copyProject,
  realRun,
  treeFingerprint,
} from "./realrun.testutil.ts";

test("templated YAML files are warnings without a Gate and a real error keeps its Gate", async (t) => {
  const original = copyProject(t, "templated-yaml");
  const before = treeFingerprint(original);

  const r = await realRun(t, [
    "test",
    original,
    "--only",
    "artifacts.structured",
  ]);

  assert.equal(r.code, 1, r.stderr);
  const s = parseReport(r);
  const found = byPath(findingsIn(s, "artifacts.structured"));
  assert.deepEqual(
    [...found].map(([path, f]) => [path, f.rule_id, f.gate]).sort(),
    [
      ["ansible/site.yaml", "templated-yaml", false],
      ["config/templates/mail.yaml", "templated-yaml", false],
      ["deploy/app.yaml", "templated-yaml", false],
      ["deploy/broken.yaml", "invalid-yaml", true],
      ["testdata/charts/lib/templates/service.yaml", "templated-yaml", false],
    ],
  );
  assert.equal(s.summary.gates, 1);

  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});
