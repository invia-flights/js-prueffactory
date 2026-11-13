// Seam A with the stand-in docker, on the test project `templated-yaml` (spec
// 19, ticket 27, finding P16): artifacts.structured is native, so the Run
// starts no tool container. A YAML file that fails at a template marker is a
// warning without a Gate, a real syntax error stays a Gate, and only the
// templates folder of a chart that repository.helm examines is skipped. The
// same project is read by a Run against a real daemon in
// templated_yaml.docker.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  byPath,
  executionIn,
  findingsIn,
  parseReport,
} from "./parse.testutil.ts";
import { copyProject, treeFingerprint } from "./realrun.testutil.ts";
import { fullReport, limitationsOf } from "./repository.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const structured = "artifacts.structured";

test("templated YAML files are warnings without a Gate and a real error keeps its Gate", async (t) => {
  const original = copyProject(t, "templated-yaml");
  const before = treeFingerprint(original);

  const r = await standInRun(t, ["test", original, "--only", structured]);

  // The one Gate is deploy/broken.yaml, whose error is on a line without a marker.
  assert.equal(r.code, 1, r.stderr);
  const s = parseReport(r);
  assert.deepEqual(
    [executionIn(s, structured).status, executionIn(s, structured).gate],
    ["completed", 1],
  );
  const found = byPath(findingsIn(s, structured));
  assert.deepEqual([...found.keys()].sort(), [
    "ansible/site.yaml",
    "config/templates/mail.yaml",
    "deploy/app.yaml",
    "deploy/broken.yaml",
    "testdata/charts/lib/templates/service.yaml",
  ]);
  const view = (path: string) => {
    const f = found.get(path);
    return [f?.rule_id, f?.severity, f?.confidence, f?.gate, f?.in_test_data];
  };
  for (const path of [
    "ansible/site.yaml",
    "config/templates/mail.yaml",
    "deploy/app.yaml",
  ]) {
    assert.deepEqual(
      view(path),
      ["templated-yaml", "warning", "suspected", false, false],
      path,
    );
  }
  assert.deepEqual(view("testdata/charts/lib/templates/service.yaml"), [
    "templated-yaml",
    "note",
    "suspected",
    false,
    true,
  ]);
  assert.deepEqual(view("deploy/broken.yaml"), [
    "invalid-yaml",
    "error",
    "confirmed",
    true,
    false,
  ]);
  assert.equal(s.summary.gates, 1);

  const limitations = limitationsOf(fullReport(r), structured);
  const templated = limitations.find(
    (l) => l.reason_code === "templated_files_not_examined",
  );
  assert.ok(templated, JSON.stringify(limitations));
  for (const path of [
    "ansible/site.yaml",
    "config/templates/mail.yaml",
    "deploy/app.yaml",
    "testdata/charts/lib/templates/service.yaml",
  ]) {
    assert.ok(
      templated.message.includes(path),
      `${path} in ${templated.message}`,
    );
  }
  for (const path of ["ansible/quoted.yaml", "deploy/broken.yaml"]) {
    assert.ok(
      !templated.message.includes(path),
      `${path} in ${templated.message}`,
    );
  }

  // The chart that repository.helm examines keeps the skip and its sentence.
  const helm = limitations.filter(
    (l) => l.reason_code === "helm_templates_skipped",
  );
  assert.deepEqual(
    helm.map((l) => l.path),
    ["charts/web/templates"],
  );
  assert.match(helm[0]?.message ?? "", /repository\.helm covers them/);

  assert.equal(treeFingerprint(original), before, "the Original changed");
  r.docker.assertNothingLeft();
});
