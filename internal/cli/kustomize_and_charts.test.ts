// Seam A with the stand-in docker, on the test project `kustomize-and-charts`
// (spec 19, ticket 25, finding P13): repository.kubernetes and
// repository.helm leave out what cannot stand alone and say so. The calls
// that the Run made show which files and charts the tools saw; the real tools
// answer in kustomize_and_charts.docker.test.ts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const kubeconformOk = '{"resources":[]}';

async function runChecks(t: TestContext, only: string): Promise<StandInRun> {
  const original = copyProject(t, "kustomize-and-charts");
  const r = await standInRun(t, ["test", original, "--only", only], {
    containers: [
      { match: { image: "kubeconform" }, stdout: kubeconformOk },
      {
        match: { cmd: "lint --strict" },
        stdout: "==> Linting x\n\n1 chart(s) linted, 0 chart(s) failed\n",
      },
    ],
  });
  assert.equal(r.code, 0, r.stderr);
  return r;
}

/** helmCommands are what the Helm containers ran, after the binary. */
function helmCommands(r: StandInRun, verb: "lint" | "template"): string[] {
  return r.docker
    .lines()
    .filter((l) => l.startsWith("create "))
    .map((l) => l.slice(l.indexOf(` ${verb} `) + 1))
    .filter((l, i, all) => l.startsWith(`${verb} `) && all.indexOf(l) === i);
}

test("repository.kubernetes validates the complete manifest and names the patches it left out", async (t) => {
  const r = await runChecks(t, "repository.kubernetes");

  const create = r.docker
    .lines()
    .find((l) => l.startsWith("create ") && l.includes("kubeconform-1"));
  assert.ok(create !== undefined, "kubeconform did not run");
  assert.ok(create.includes("/snapshot/deploy/deployment.yaml"), create);
  for (const notChecked of [
    "patches/replicas.yaml",
    "patches/image.yaml",
    "patches/json.yaml",
    "probe-patch.yaml",
    "kustomization.yaml",
    "Chart.yaml",
    "values",
    "/ci/",
  ]) {
    assert.ok(!create.includes(notChecked), `${notChecked} in ${create}`);
  }
  const limitation = r.report.limitations.find(
    (l) => l.reason_code === "kustomize_patches_not_validated",
  );
  assert.ok(limitation !== undefined, JSON.stringify(r.report.limitations));
  assert.equal(limitation.check_id, "repository.kubernetes");
  assert.match(limitation.message, /^3 files that a kustomization file names/);
  for (const patch of [
    "components/probes/probe-patch.yaml",
    "deploy/patches/image.yaml",
    "deploy/patches/replicas.yaml",
  ]) {
    assert.ok(limitation.message.includes(patch), limitation.message);
  }
  // A JSON patch is no resource, so it was never going to be validated.
  assert.ok(!limitation.message.includes("json.yaml"), limitation.message);
  assert.deepEqual(r.report.findings, []);
});

test("repository.kubernetes renders the chart with its parent and not the library chart or the subchart on their own", async (t) => {
  const r = await runChecks(t, "repository.kubernetes");

  const templates = helmCommands(r, "template");
  assert.deepEqual(templates.sort(), [
    "template jspf /snapshot/charts/app",
    "template jspf /snapshot/charts/app -f /snapshot/charts/app/values-dev.yaml",
    "template jspf /snapshot/charts/plain",
  ]);
});

test("repository.helm lints the library chart, not the subchart, and renders neither", async (t) => {
  const r = await runChecks(t, "repository.helm");

  assert.deepEqual(helmCommands(r, "lint").sort(), [
    "lint --strict /snapshot/charts/app",
    "lint --strict /snapshot/charts/common",
    "lint --strict /snapshot/charts/plain",
  ]);
  assert.deepEqual(helmCommands(r, "template").sort(), [
    "template jspf /snapshot/charts/app",
    "template jspf /snapshot/charts/app -f /snapshot/charts/app/values-dev.yaml",
    "template jspf /snapshot/charts/plain",
  ]);
});

test("repository.helm counts the values files no render used, for the chart that has them only", async (t) => {
  const r = await runChecks(t, "repository.helm");

  const limitations = r.report.limitations.filter(
    (l) => l.reason_code === "helm_values_files_not_rendered",
  );
  assert.equal(limitations.length, 1, JSON.stringify(limitations));
  const lim = limitations[0];
  assert.ok(lim !== undefined);
  assert.equal(lim.check_id, "repository.helm");
  assert.equal(lim.path, "charts/app/Chart.yaml");
  assert.match(
    lim.message,
    /^the chart in charts\/app has 3 more values files that were not rendered/,
  );
});

test("list-checks without Docker: a project whose only manifest is a named patch has no target for repository.kubernetes", async (t) => {
  const dir = projectWith(t, {
    "package.json": '{"name":"demo","version":"1.0.0"}',
    "deploy/kustomization.yaml": "patches:\n  - path: patch.yaml\n",
    "deploy/patch.yaml":
      "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 3\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const [applicability, reason] = applicabilityAt(
    l,
    "repository.kubernetes",
    "project",
  );
  assert.equal(applicability, "not_applicable", reason);
});

test("a chart's Chart.yaml, values files and ci files are no manifests: kubeconform gets nothing from a chart that renders nothing", async (t) => {
  const keys = "apiVersion: apps/v1\nkind: Deployment\nreplicas: 2\n";
  const original = projectWith(t, {
    "package.json": '{"name":"demo","version":"1.0.0"}',
    "k/Chart.yaml": "apiVersion: v2\nname: app\nversion: 0.1.0\n",
    "k/Chart.lock": keys,
    "k/values.yaml": keys,
    "k/values-dev.yaml": keys,
    "k/values.schema.yaml": keys,
    "k/ci/smoke-values.yaml": keys,
  });

  const r = await standInRun(
    t,
    ["test", original, "--only", "repository.kubernetes"],
    {
      containers: [{ match: { image: "kubeconform" }, stdout: kubeconformOk }],
    },
  );

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    r.docker
      .lines()
      .filter((l) => l.startsWith("create ") && l.includes("kubeconform-")),
    [],
  );
  assert.deepEqual(r.report.findings, []);
});
