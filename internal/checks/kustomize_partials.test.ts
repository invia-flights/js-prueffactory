// What repository.kubernetes leaves out because it cannot stand alone (spec
// 19, ticket 25, finding P13): the patches and components that a
// `kustomization` file names, the kustomization files themselves, and a
// chart's own support files. A complete manifest beside them is still a
// target. Fast tests without Docker.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Applicable, NotApplicable } from "../resultset/types.ts";
import { brackets } from "../testkit/nesting.testutil.ts";
import { impl, projectContext, tree } from "./checks.testutil.ts";
import {
  kubernetesManifests,
  kubernetesSelection,
} from "./kubernetes_manifests.ts";
import { kustomizeReferences, scanKustomize } from "./kustomize.ts";
import { maxProjectFileBytes } from "./readcap.ts";
import { Turns } from "./turns.ts";

const partial =
  "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 3\n";
const complete =
  "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 1\n";
const v2Chart = "apiVersion: v2\nname: app\nversion: 0.1.0\n";

const kustomization = `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
patches:
  - path: patches/replicas.yaml
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: web
patchesStrategicMerge:
  - patches/image.yaml
  - |-
    apiVersion: apps/v1
    kind: Deployment
    metadata:
      name: web
patchesJson6902:
  - target: {group: apps, version: v1, kind: Deployment, name: web}
    path: patches/json.yaml
components:
  - ../components/probes
`;

test("a patch that a kustomization file names is no manifest, and a complete manifest beside it still is", (t) => {
  const proj = tree(t, {
    "deploy/kustomization.yaml": kustomization,
    "deploy/deployment.yaml": complete,
    "deploy/patches/replicas.yaml": partial,
    "deploy/patches/image.yaml": partial,
    "deploy/patches/json.yaml":
      "- op: replace\n  path: /spec/replicas\n  value: 2\n",
    "deploy/patches/unnamed.yaml": complete,
    "components/probes/kustomization.yaml":
      "apiVersion: kustomize.config.k8s.io/v1alpha1\nkind: Component\npatches:\n  - path: probe-patch.yaml\n",
    "components/probes/probe-patch.yaml": partial,
  });

  const [manifests, tooLarge, tooDeep] = kubernetesManifests(proj);

  assert.deepEqual(manifests, [
    "deploy/deployment.yaml",
    "deploy/patches/unnamed.yaml",
  ]);
  assert.deepEqual([tooLarge, tooDeep], [[], []]);
  assert.deepEqual(kustomizeReferences(proj).patches, [
    "components/probes/probe-patch.yaml",
    "deploy/patches/image.yaml",
    "deploy/patches/json.yaml",
    "deploy/patches/replicas.yaml",
  ]);
  // The Check names the patches it would have validated; a JSON patch is no
  // resource.
  assert.deepEqual(kubernetesSelection(proj).patches, [
    "components/probes/probe-patch.yaml",
    "deploy/patches/image.yaml",
    "deploy/patches/replicas.yaml",
  ]);
});

test("a file that a component entry names is left out like a patch", (t) => {
  const proj = tree(t, {
    "k/kustomization.yml":
      "components:\n  - frag.yaml\n  - ./sub/../frag2.yaml\n",
    "k/frag.yaml": partial,
    "k/frag2.yaml": partial,
    "k/other.yaml": complete,
  });

  assert.deepEqual(kubernetesManifests(proj)[0], ["k/other.yaml"]);
});

test("a path that leaves the project, an absolute path, a URL and an alias name no file", (t) => {
  const proj = tree(t, {
    "outer.yaml": complete,
    "app/outer.yaml": complete,
    "app/kustomization.yaml":
      "x: &p ../outer.yaml\npatchesStrategicMerge:\n  - ../../outer.yaml\n  - ../../../etc/hosts\n  - /outer.yaml\n  - https://example.test/p.yaml\n  - *p\n  - ''\n  - 5\n  - [nested]\npatches:\n  - path: ../outer.yaml\n  - path: [x]\n  - 7\ncomponents: not-a-list\n",
  });

  const refs = kustomizeReferences(proj);

  // Only ../outer.yaml (written as a path, not as an alias) is inside the
  // project; the rest is not a file of the project.
  assert.deepEqual(refs.patches, ["outer.yaml"]);
  assert.deepEqual(kubernetesManifests(proj)[0], ["app/outer.yaml"]);
});

test("kustomization files are no manifests, and a file with another name is one", (t) => {
  const proj = tree(t, {
    "a/kustomization.yaml":
      "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: [x.yaml]\n",
    "b/kustomization.yml": "resources: [x.yaml]\n",
    "c/Kustomization.yaml": complete, // another name: a manifest
  });

  assert.deepEqual(kubernetesManifests(proj)[0], ["c/Kustomization.yaml"]);
});

test("a kustomization file in Test data, Build output or node_modules names nothing", (t) => {
  const proj = tree(t, {
    "test/fixtures/kustomization.yaml": "patches:\n  - path: p.yaml\n",
    "test/fixtures/p.yaml": partial,
    "dist/kustomization.yaml": "patches:\n  - path: p.yaml\n",
    "node_modules/x/kustomization.yaml": "patches:\n  - path: p.yaml\n",
    "node_modules/x/p.yaml": partial,
    "dist/p.yaml": partial,
  });

  assert.deepEqual(kustomizeReferences(proj).patches, []);
});

test("a patch the project names through a link outside the project is not followed", (t) => {
  // The reader never opens a path it computed from a kustomization file: it
  // only matches it against the files of the project.
  const proj = tree(t, {
    "k/kustomization.yaml": "patches:\n  - path: ../../../../../etc/passwd\n",
    "k/pod.yaml": complete,
  });

  assert.deepEqual(kustomizeReferences(proj).patches, []);
  assert.deepEqual(kubernetesManifests(proj)[0], ["k/pod.yaml"]);
});

test("a chart's own files are no manifests, files of the project beside a chart still are", (t) => {
  const keys = "apiVersion: apps/v1\nkind: Deployment\nreplicas: 2\n";
  const proj = tree(t, {
    "chart/Chart.yaml": v2Chart + "kind: application\n",
    "chart/Chart.lock": keys,
    "chart/values.yaml": keys,
    "chart/values-dev.yaml": keys,
    "chart/values-qa.yml": keys,
    "chart/values.schema.yaml": keys,
    "chart/ci/smoke-values.yaml": keys,
    "chart/ci/deep/x.yaml": keys,
    "chart/templates/d.yaml": complete,
    "chart/crds/crd.yaml":
      "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\n",
    "chart/examples/values.yaml": keys, // not the chart's folder itself
    "other/values.yaml": keys, // no chart here
    "other/ci/x.yaml": keys,
    "chart/charts/sub/Chart.yaml": v2Chart,
    "chart/charts/sub/values.yaml": keys,
    "chart/charts/sub/ci/y.yaml": keys,
  });

  assert.deepEqual(kubernetesManifests(proj)[0], [
    "chart/crds/crd.yaml",
    "chart/examples/values.yaml",
    "other/ci/x.yaml",
    "other/values.yaml",
  ]);
});

test("a project whose only Kubernetes-like file is a named patch has no target for repository.kubernetes", (t) => {
  const proj = tree(t, {
    "package.json": "{}",
    "deploy/kustomization.yaml": "patches:\n  - path: patch.yaml\n",
    "deploy/patch.yaml": partial,
  });

  const [got, reason] = impl("repository.kubernetes").applicability(
    proj,
    projectContext(proj),
  );

  assert.equal(got, NotApplicable, reason);
  assert.notEqual(reason, "");
});

test("a complete manifest beside the kustomization file is a target", (t) => {
  const proj = tree(t, {
    "package.json": "{}",
    "deploy/kustomization.yaml": "patches:\n  - path: patch.yaml\n",
    "deploy/patch.yaml": partial,
    "deploy/pod.yaml": complete,
  });

  assert.equal(
    impl("repository.kubernetes").applicability(proj, projectContext(proj))[0],
    Applicable,
  );
});

test("a kustomization file that names 100,000 patches is read in full and names those that exist", (t) => {
  const entries: string[] = [];
  for (let i = 0; i < 100_000; i++) {
    entries.push(`  - path: patches/p${String(i)}.yaml`);
  }
  const files: Record<string, string> = {
    "deploy/kustomization.yaml": "patches:\n" + entries.join("\n") + "\n",
    "deploy/pod.yaml": complete,
  };
  for (const i of [0, 1, 99_999]) {
    files[`deploy/patches/p${String(i)}.yaml`] = partial;
  }
  const proj = tree(t, files);

  const started = Date.now();
  const refs = kustomizeReferences(proj);

  assert.deepEqual(refs.patches, [
    "deploy/patches/p0.yaml",
    "deploy/patches/p1.yaml",
    "deploy/patches/p99999.yaml",
  ]);
  assert.deepEqual(kubernetesManifests(proj)[0], ["deploy/pod.yaml"]);
  assert.ok(Date.now() - started < 30_000, "reading it took too long");
});

test("a kustomization file nested deeper than 1,000 levels is not read and is named as too deep", (t) => {
  const proj = tree(t, {
    "deploy/kustomization.yaml": `patches:\n  - path: patch.yaml\nx: ${brackets(2000)}\n`,
    "deploy/patch.yaml": partial,
  });

  const refs = kustomizeReferences(proj);
  const [manifests, tooLarge, tooDeep] = kubernetesManifests(proj);

  assert.deepEqual(refs.tooDeep, ["deploy/kustomization.yaml"]);
  assert.deepEqual(refs.patches, []);
  // The patch is judged as a complete manifest: nothing says it is a patch.
  assert.deepEqual(manifests, ["deploy/patch.yaml"]);
  assert.deepEqual(tooLarge, []);
  assert.deepEqual(tooDeep, ["deploy/kustomization.yaml"]);
});

test("a kustomization file over the size limit is named as too large and names no patch", (t) => {
  const proj = tree(t, {
    "deploy/kustomization.yaml":
      "patches:\n  - path: patch.yaml\n# " +
      "x".repeat(maxProjectFileBytes) +
      "\n",
    "deploy/patch.yaml": partial,
  });

  const [manifests, tooLarge] = kubernetesManifests(proj);

  assert.deepEqual(manifests, ["deploy/patch.yaml"]);
  assert.deepEqual(tooLarge, ["deploy/kustomization.yaml"]);
});

test("a kustomization file that is not a mapping names nothing", (t) => {
  const proj = tree(t, {
    "a/kustomization.yaml": "- patches\n- p.yaml\n",
    "b/kustomization.yaml": "# nothing yet\n",
    "c/kustomization.yaml": "patches: p.yaml\n", // not a list
    "c/p.yaml": partial,
  });

  assert.deepEqual(kustomizeReferences(proj).patches, []);
});

test("the scan reads the kustomization files in turns, and a later call gets its answer", async (t) => {
  const proj = tree(t, {
    "deploy/kustomization.yaml": "patches:\n  - path: p.yaml\n",
    "deploy/p.yaml": partial,
  });

  await scanKustomize(proj, new Turns(new AbortController().signal));
  const first = kustomizeReferences(proj);
  await scanKustomize(proj, new Turns(new AbortController().signal));

  assert.deepEqual(first.patches, ["deploy/p.yaml"]);
  assert.equal(kustomizeReferences(proj), first, "the answer was read again");
});

test("the scan of the kustomization files ends with the signal", async (t) => {
  const proj = tree(t, {
    "deploy/kustomization.yaml": "patches:\n  - path: p.yaml\n",
  });
  const ended = new AbortController();
  ended.abort();

  await assert.rejects(scanKustomize(proj, new Turns(ended.signal)));
});
