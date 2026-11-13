// repository.helm and the charts that cannot stand alone (spec 19, ticket 25,
// finding P13), without Docker: a library chart is linted and not rendered, a
// chart in another chart's `charts` folder is neither linted nor rendered
// (its parent renders it), a schema of the values is no values file, and a
// chart with values files that no render used carries the Limitation
// `helm_values_files_not_rendered` with their count.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ContainerSpec } from "../docker/driver.ts";
import { tree } from "./checks.testutil.ts";
import { helmCharts } from "./repository_helm.ts";
import type { Answer } from "./unreadable_output.testutil.ts";
import { run } from "./unreadable_output.testutil.ts";

const chart = (extra = ""): string =>
  "apiVersion: v2\nname: web\nversion: 0.1.0\n" + extra;

const lintOk: Answer = {
  stdout: "==> Linting x\n\n1 chart(s) linted, 0 chart(s) failed\n",
};

/** helmCalls are the `helm lint` and `helm template` commands the Check ran. */
function helmCalls(specs: readonly ContainerSpec[]): string[] {
  return specs
    .map((s) => (s.cmd ?? []).slice(1).join(" "))
    .filter((c) => c.startsWith("lint ") || c.startsWith("template "));
}

test("a library chart is linted and not rendered", async (t) => {
  const specs: ContainerSpec[] = [];
  const res = await run(
    t,
    "repository.helm",
    {
      "charts/common/Chart.yaml": chart("type: library\n"),
      "charts/common/values.yaml": "a: 1\n",
      "charts/common/values-dev.yaml": "a: 2\n",
      "charts/common/templates/_helpers.tpl": '{{- define "x" -}}{{- end -}}\n',
    },
    (spec) => {
      specs.push(spec);
      return lintOk;
    },
  );

  assert.deepEqual(helmCalls(specs), ["lint --strict /snapshot/charts/common"]);
  assert.equal(res.status, "completed");
  assert.deepEqual(res.findings ?? [], []);
  // A chart that is never rendered has no values files left out of a render.
  assert.deepEqual(res.limitations ?? [], []);
});

test("a chart in the charts folder of another chart is neither linted nor rendered, and its parent is", async (t) => {
  const specs: ContainerSpec[] = [];
  const res = await run(
    t,
    "repository.helm",
    {
      "charts/app/Chart.yaml": chart(
        "dependencies:\n  - name: sub\n    version: 0.1.0\n",
      ),
      "charts/app/charts/sub/Chart.yaml": chart(),
      "charts/app/charts/sub/values.yaml": "a: 1\n",
      "charts/app/charts/sub/values-dev.yaml": "a: 2\n",
    },
    (spec) => {
      specs.push(spec);
      return lintOk;
    },
  );

  assert.deepEqual(helmCalls(specs), [
    "template jspf /snapshot/charts/app",
    "lint --strict /snapshot/charts/app",
  ]);
  assert.equal(res.status, "completed");
  assert.deepEqual(res.limitations ?? [], []);
});

test("charts in the charts folder of the root chart are its subcharts", async (t) => {
  const specs: ContainerSpec[] = [];
  await run(
    t,
    "repository.helm",
    {
      "charts/vendor/Chart.yaml": chart(),
      "charts/other/Chart.yaml": chart(),
      "Chart.yaml": chart(),
    },
    (spec) => {
      specs.push(spec);
      return lintOk;
    },
  );

  assert.deepEqual(helmCalls(specs), [
    "template jspf /snapshot",
    "lint --strict /snapshot",
  ]);
});

test("charts in a charts folder of a project without a root chart are charts of their own", async (t) => {
  const specs: ContainerSpec[] = [];
  await run(
    t,
    "repository.helm",
    { "charts/vendor/Chart.yaml": chart(), "charts/other/Chart.yaml": chart() },
    (spec) => {
      specs.push(spec);
      return lintOk;
    },
  );

  assert.deepEqual(helmCalls(specs).sort(), [
    "lint --strict /snapshot/charts/other",
    "lint --strict /snapshot/charts/vendor",
    "template jspf /snapshot/charts/other",
    "template jspf /snapshot/charts/vendor",
  ]);
});

test("the schema of the values is no values file", (t) => {
  const proj = tree(t, {
    "c/Chart.yaml": chart(),
    "c/values.yaml": "a: 1\n",
    "c/values.schema.yaml": "type: object\n",
    "c/values-dev.yaml": "a: 2\n",
  });

  assert.deepEqual(
    helmCharts(proj).map((c) => c.values),
    [["values-dev.yaml"]],
  );
});

test("values files that no render used are counted in one Limitation of the chart", async (t) => {
  const specs: ContainerSpec[] = [];
  const res = await run(
    t,
    "repository.helm",
    {
      "charts/app/Chart.yaml": chart(),
      "charts/app/values.yaml": "a: 1\n",
      "charts/app/values-dev.yaml": "a: 2\n", // rendered
      "charts/app/values-qa.yml": "a: 3\n", // Helm reads .yaml only here
      "charts/app/values.schema.yaml": "type: object\n",
      "charts/app/ci/smoke-values.yaml": "a: 4\n",
      "charts/app/ci/load-values.yaml": "a: 5\n",
      "charts/app/ci/notes.yaml": "a: 6\n", // no values file
      "charts/plain/Chart.yaml": chart(),
      "charts/plain/values.yaml": "a: 1\n",
    },
    (spec) => {
      specs.push(spec);
      return lintOk;
    },
  );

  const limitations = (res.limitations ?? []).filter(
    (l) => l.reason_code === "helm_values_files_not_rendered",
  );
  assert.equal(limitations.length, 1, JSON.stringify(res.limitations));
  const lim = limitations[0];
  assert.ok(lim !== undefined);
  assert.equal(lim.check_id, "repository.helm");
  assert.equal(lim.path, "charts/app/Chart.yaml");
  assert.match(
    lim.message,
    /^the chart in charts\/app has 3 more values files that were not rendered/,
  );
  assert.match(lim.message, /only the default values/);
  // The default and the values-dev.yaml are rendered, the schema is not.
  assert.deepEqual(
    helmCalls(specs)
      .filter((c) => c.startsWith("template jspf /snapshot/charts/app"))
      .sort(),
    [
      "template jspf /snapshot/charts/app",
      "template jspf /snapshot/charts/app -f /snapshot/charts/app/values-dev.yaml",
    ],
  );
});

test("a chart blocked by its dependencies has no values Limitation, it was not rendered at all", async (t) => {
  const res = await run(
    t,
    "repository.helm",
    {
      "c/Chart.yaml": chart(
        "dependencies:\n  - name: redis\n    version: 1.0.0\n",
      ),
      "c/ci/a-values.yaml": "a: 1\n",
    },
    () => lintOk,
  );

  assert.deepEqual(
    (res.limitations ?? []).map((l) => l.reason_code),
    ["chart_dependencies_not_vendored"],
  );
});
