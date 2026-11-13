// repository.helm and a chart folder or a values file with a comma or a
// double quote in its name (spec 19, ticket 22, finding P17), without Docker.
// Helm reads the value of `-f` as one CSV list, so `-f charts/web,api/values-
// prod.yaml` opens `charts/web` (seen with the pinned 3.22.1, see the
// ticket). The chart folder as an argument, `helm lint` and the default
// values are read literally. The Check writes the path of a values file as
// one CSV field, and the Finding still names the file that was committed.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ContainerSpec } from "../docker/driver.ts";
import { HelmBin } from "../toolvolume/toolvolume.ts";
import { helmTemplateCommand } from "./repository_helm.ts";
import type { Answer } from "./unreadable_output.testutil.ts";
import { run } from "./unreadable_output.testutil.ts";

const chart = "apiVersion: v2\nname: web\nversion: 0.1.0\n";

/** valuesArg is the value of the `-f` of a `helm template` command. */
function valuesArg(cmd: readonly string[]): string | undefined {
  const at = cmd.indexOf("-f");
  return at < 0 ? undefined : cmd[at + 1];
}

/** csvFields reads a value of a flag the way Helm's flag library does. */
function csvFields(value: string): string[] {
  // The subset of CSV that a quoted path needs: one record, quoted or bare.
  if (!value.startsWith('"')) {
    assert.ok(
      !value.includes('"'),
      `Helm: bare " in non-quoted-field: ${value}`,
    );
    return value.split(",");
  }
  assert.ok(value.endsWith('"'), value);
  return [value.slice(1, -1).replaceAll('""', '"')];
}

const table: [string, string, boolean][] = [
  // name of the chart folder, name of the values file, whether it is quoted
  ["charts/web,api", "values-prod.yaml", true],
  ["charts/web", "values,prod.yaml", true],
  ["charts/web,api", "values,prod.yaml", true],
  ['charts/we"b', "values-prod.yaml", true],
  ["charts/web", 'values"prod.yaml', true],
  ["charts/web", 'values,"x".yaml', true],
  // Helm reads these literally.
  ["charts/we*b?[x]{y}", "values-prod.yaml", false],
  ["charts/web", "values-[a]{b}*?.yaml", false],
  ["charts/web", "values prod.yaml", false],
  ["charts/web", "values-prod.yaml", false],
];

for (const [folder, name, quoted] of table) {
  test(`the values file ${name} of ${folder} is one path for Helm`, () => {
    const full = "/snapshot/" + folder + "/" + name;
    const cmd = helmTemplateCommand(folder, name);
    assert.deepEqual(cmd.slice(0, 4), [
      HelmBin,
      "template",
      "jspf",
      "/snapshot/" + folder,
    ]);
    const arg = valuesArg(cmd);
    assert.ok(arg !== undefined);
    // Read as Helm reads it, the flag holds the one path.
    assert.deepEqual(csvFields(arg), [full]);
    assert.equal(arg !== full, quoted, arg);
  });
}

test("the defaults of a chart in a folder with a comma are rendered without a values flag", () => {
  assert.deepEqual(helmTemplateCommand("charts/web,api", ""), [
    HelmBin,
    "template",
    "jspf",
    "/snapshot/charts/web,api",
  ]);
});

test("a chart in a folder with a comma and a values file with a comma are rendered and a failure is shown at the file that was committed", async (t) => {
  const specs: ContainerSpec[] = [];
  const answer = (spec: ContainerSpec): Answer => {
    specs.push(spec);
    const cmd = spec.cmd ?? [];
    if (cmd[1] === "lint") {
      return {
        stdout: "==> Linting web\n\n1 chart(s) linted, 0 chart(s) failed\n",
      };
    }
    const values = valuesArg(cmd);
    if (values === undefined) {
      return { stdout: "---\n# rendered\n" };
    }
    // Helm splits what is not one CSV field, and finds no such file.
    const fields = csvFields(values);
    if (fields.length !== 1) {
      return {
        exitCode: 1,
        stderr: `Error: open ${fields[0] ?? ""}: no such file or directory`,
      };
    }
    return fields[0]?.endsWith("values-broken.yaml") === true
      ? {
          exitCode: 1,
          stderr:
            "Error: template: web/templates/service.yaml:7:22: nil pointer",
        }
      : { stdout: "---\n# rendered with a values file\n" };
  };
  const res = await run(
    t,
    "repository.helm",
    {
      "charts/web,api/Chart.yaml": chart,
      "charts/web,api/values.yaml": "a: 1\n",
      "charts/web,api/values-broken.yaml": "a: 2\n",
      "charts/web,api/values,ci.yaml": "a: 3\n",
    },
    answer,
  );

  assert.deepEqual([res.status, res.reasonCode ?? ""], ["completed", ""]);
  const rendering = (res.findings ?? []).filter(
    (f) => f.rule_id === "helm.template",
  );
  assert.deepEqual(
    rendering.map((f) => f.locations[0]?.path),
    ["charts/web,api/values-broken.yaml"],
  );
  assert.match(rendering[0]?.evidence[0]?.text ?? "", /nil pointer/);
  assert.equal(rendering[0]?.gate, false);
  const flags = specs
    .map((s) => valuesArg(s.cmd ?? []))
    .filter((v) => v !== undefined);
  assert.deepEqual(flags.sort(), [
    '"/snapshot/charts/web,api/values,ci.yaml"',
    '"/snapshot/charts/web,api/values-broken.yaml"',
  ]);
});
