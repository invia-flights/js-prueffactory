// Kustomize patches, library charts, subcharts and extra values files, end to
// end with a real Docker daemon (spec 19, ticket 25, finding P13). The audit
// reproduced which files the Checks pick and only suspected the errors that
// follow: kubeconform failing a patch that is a partial Deployment, `helm lint`
// or `helm template` failing a library chart and a chart vendored under
// another chart's `charts` folder, and Helm reading `values.schema.yaml` as a
// values file. The project `kustomize-and-charts` holds one of each. These
// tests were written without a Docker daemon and have not been run; the first
// run on a machine with Docker records in the ticket which of the suspected
// errors the old build gave (the tests state the behaviour after the fix).
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import {
  executionOf,
  findingsOf,
  fullReport,
  limitationsOf,
} from "./repository.testutil.ts";

test("a Kustomize patch gives no Finding and is named, a complete manifest beside it is validated, and the chart files that are no resources are left out", async (t) => {
  const original = copyProject(t, "kustomize-and-charts");

  const r = await realRun(t, [
    "test",
    original,
    "--only",
    "repository.kubernetes",
  ]);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  const e = executionOf(s, "repository.kubernetes");
  assert.deepEqual([e.status, e.gate], ["completed", 0], e.reason ?? "");
  // The patches are partial Deployments (no selector, no template, or no
  // containers) that kubeconform would fail as complete ones; the values
  // files and ci files carry `apiVersion` and `kind` keys that are no resource.
  assert.deepEqual(
    findingsOf(s, "repository.kubernetes").map((f) => f.locations[0]?.path),
    [],
  );
  const named = limitationsOf(s, "repository.kubernetes").filter(
    (l) => l.reason_code === "kustomize_patches_not_validated",
  );
  assert.equal(named.length, 1, JSON.stringify(s.limitations));
  for (const patch of [
    "components/probes/probe-patch.yaml",
    "deploy/patches/image.yaml",
    "deploy/patches/replicas.yaml",
  ]) {
    assert.ok(named[0]?.message.includes(patch), named[0]?.message);
  }
  // The complete manifest and the three charts' templates were validated:
  // kubeconform's own tool entry is there and it exited 0.
  assert.equal(e.tool?.name, "kubeconform");
  assertNothingLeft(r);
});

test("the library chart is linted and not rendered, the subchart is neither, and the parent is rendered with it", async (t) => {
  const original = copyProject(t, "kustomize-and-charts");

  const r = await realRun(t, ["test", original, "--only", "repository.helm"]);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  const e = executionOf(s, "repository.helm");
  assert.deepEqual([e.status, e.gate], ["completed", 0], e.reason ?? "");
  const findings = findingsOf(s, "repository.helm");
  // No chart fails to render: the library chart is not rendered, and the
  // subchart's template is rendered with its parent.
  assert.deepEqual(
    findings.filter((f) => f.rule_id === "helm.template"),
    [],
  );
  // Nothing is said about the subchart on its own, as a lint of it would.
  assert.deepEqual(
    findings.filter((f) =>
      (f.locations[0]?.path ?? "").startsWith("charts/app/charts/sub/"),
    ),
    [],
  );
  // `values.schema.yaml` was no values file: no render of it failed, and the
  // chart with extra values files says how many no render used.
  const unused = limitationsOf(s, "repository.helm").filter(
    (l) => l.reason_code === "helm_values_files_not_rendered",
  );
  // Only charts/app has more values files than the default one; charts/plain
  // has the default values file only and no such Limitation.
  assert.deepEqual(
    unused.map((l) => l.path),
    ["charts/app/Chart.yaml"],
  );
  assert.match(unused[0]?.message ?? "", /has 3 more values files/);
  assertNothingLeft(r);
});
