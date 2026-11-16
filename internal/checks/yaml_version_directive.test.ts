// A YAML file that starts with %YAML 1.1 or %YAML 1.2 is read by every reader
// of the tool that reads YAML (spec 18, P3). go-yaml refused 1.2 as
// "found incompatible YAML document"; the readers share one parser, so each
// of them is shown here. Any other version keeps the error.
import assert from "node:assert/strict";
import { test } from "node:test";

import { project } from "../discovery/discovery.testutil.ts";
import { PnpmWorkspaces } from "../discovery/pnpm_workspace.ts";
import { fragmentCopy } from "./api_fragments.ts";
import { tree, writeTree } from "./checks.testutil.ts";
import { parseStructured } from "./artifacts_structured.ts";
import { readCIDoc } from "./gitlab_ci_yaml.ts";
import { kubernetesManifests } from "./kubernetes_manifests.ts";

const versions = ["1.1", "1.2"];

test("the parse of artifacts.structured accepts %YAML 1.1 and 1.2, and keeps the error of 1.3 and 2.0 on line 1", () => {
  for (const v of versions) {
    assert.equal(
      parseStructured("a.yaml", Buffer.from(`%YAML ${v}\n---\na: 1\n`)),
      null,
      v,
    );
  }
  for (const v of ["1.3", "2.0"]) {
    assert.deepEqual(
      parseStructured("a.yaml", Buffer.from(`%YAML ${v}\n---\na: 1\n`)),
      {
        rule: "invalid-yaml",
        line: 1,
        column: 0,
        message: "found incompatible YAML document",
      },
      v,
    );
  }
});

test("a directive after the first document is still an error of the same kind as before", () => {
  // Two %YAML directives of one document stay an error whatever the versions.
  const got = parseStructured(
    "a.yaml",
    Buffer.from("%YAML 1.2\n%YAML 1.2\n---\na: 1\n"),
  );
  assert.equal(got?.message, "found duplicate %YAML directive");
});

test("the compose files of Discovery may start with %YAML 1.1 or 1.2", () => {
  for (const v of versions) {
    const p = project({
      "compose.yaml": `%YAML ${v}\n---\nservices:\n  cache:\n    image: redis:7\n`,
    });
    assert.deepEqual(p.composeProblems, [], v);
    assert.equal(
      p.services.find((s) => s.name === "cache")?.family,
      "redis",
      v,
    );
  }
  const p = project({
    "compose.yaml": "%YAML 1.3\n---\nservices:\n  cache:\n    image: redis:7\n",
  });
  assert.deepEqual(p.composeProblems, [
    {
      path: "compose.yaml",
      reason:
        "it is not valid YAML of the compose format: yaml: found incompatible YAML document",
      messages: [],
      more: 0,
    },
  ]);
});

test("a .gitlab-ci.yml may start with %YAML 1.1 or 1.2", () => {
  for (const v of versions) {
    const doc = readCIDoc(
      Buffer.from(`%YAML ${v}\n---\nstages: [test]\ntest:\n  script: [ls]\n`),
    );
    assert.ok(doc.value !== null, v);
  }
  assert.throws(
    () => readCIDoc(Buffer.from("%YAML 1.3\n---\nstages: [test]\n")),
    /found incompatible YAML document/,
  );
});

test("a Kubernetes manifest may start with %YAML 1.1 or 1.2", (t) => {
  const manifest = (v: string): string =>
    `%YAML ${v}\n---\napiVersion: v1\nkind: Pod\nmetadata:\n  name: p\n`;
  const proj = tree(t, {
    "k8s/one-one.yaml": manifest("1.1"),
    "k8s/one-two.yaml": manifest("1.2"),
    "k8s/one-three.yaml": manifest("1.3"),
  });
  const [manifests] = kubernetesManifests(proj);
  assert.deepEqual(manifests, ["k8s/one-one.yaml", "k8s/one-two.yaml"]);
});

test("an OpenAPI description may start with %YAML 1.1 or 1.2, and its fragment copy keeps the lines", () => {
  for (const v of versions) {
    const text = `%YAML ${v}\n---\nopenapi: 3.0.3\ninfo:\n  title: Orders\n  version: "1"\npaths:\n`;
    const out = fragmentCopy(Buffer.from(text));
    assert.ok(out !== null, v);
    assert.equal(
      Buffer.from(out).toString(),
      text.replace("paths:\n", "paths: {}\n"),
      v,
    );
  }
});

test("a pnpm-workspace.yaml may start with %YAML 1.1 or 1.2", (t) => {
  for (const v of versions) {
    const root = writeTree(t, {
      "package.json": "{}",
      "pnpm-workspace.yaml": `%YAML ${v}\n---\npackages:\n  - "pkg/*"\n`,
      "pkg/a/package.json": '{"name":"pkg/a"}',
    });
    const got = new PnpmWorkspaces(root).membership("pkg/a");
    assert.equal(got.folder, ".", v);
  }
});
