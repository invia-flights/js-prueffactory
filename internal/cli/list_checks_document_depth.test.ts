// Seam A without Docker: a YAML or JSON file that nests deeper than 1,000
// levels does not end list-checks and does not change what the Checks that
// read such files say about the rest of the project (spec 15, P1).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { call } from "./cli.testutil.ts";
import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";
import { brackets } from "../testkit/nesting.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const schemaFile = JSON.stringify({
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
});

const base: Record<string, string> = {
  "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
  "schemas/user.schema.json": schemaFile,
  "k8s/deploy.yaml":
    "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n",
  "api/openapi.yaml":
    "openapi: 3.0.3\ninfo:\n  title: demo\n  version: '1'\npaths: {}\n",
};

const affected = ["schema.compile", "api.lint", "repository.kubernetes"];

async function rowsOf(t: TestContext, files: Record<string, string>) {
  const l = await listChecksJSON(t, projectWith(t, files), "--format", "json");
  return affected.map((id) => applicabilityAt(l, id, "project"));
}

for (const [name, file, content] of [
  ["a YAML file of 5,000 nested brackets", "data.yaml", brackets(5000) + "\n"],
  ["a JSON file of 5,000 nested arrays", "data.json", brackets(5000)],
  [
    "a YAML file of 5,000 nested brackets in Test data",
    "test/fixtures/data.yaml",
    brackets(5000) + "\n",
  ],
] as const) {
  test(`list-checks shows the same rows with ${name} as without it`, async (t) => {
    const without = await rowsOf(t, base);

    const withFile = await rowsOf(t, { ...base, [file]: content });

    assert.deepEqual(
      without.map(([a]) => a),
      ["applicable", "applicable", "applicable"],
    );
    assert.deepEqual(withFile, without);
  });
}

test("list-checks exits 0 and prints no warning for the 10 KB file of 5,000 brackets", async (t) => {
  const dir = projectWith(t, { ...base, "data.yaml": brackets(5000) + "\n" });

  const r = await call(noDocker(t), "list-checks", dir, "--format", "json");

  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
});

test("list-checks shows a Check as applicable when its only target is nested too deep, so that the Run can name the file", async (t) => {
  const deepFiles: [string, string, Record<string, string>][] = [
    [
      "schema.compile",
      "schema",
      {
        "schema.yaml": `$schema: https://json-schema.org/draft/2020-12/schema\nx: ${brackets(5000)}\n`,
      },
    ],
    [
      "repository.kubernetes",
      "manifest",
      {
        "deploy.yaml": `apiVersion: v1\nkind: ConfigMap\ndata: ${brackets(5000)}\n`,
      },
    ],
    [
      "api.lint",
      "OpenAPI file",
      { "openapi.json": `{"openapi":"3.0.3","x":${brackets(5000)}}` },
    ],
  ];
  for (const [id, what, files] of deepFiles) {
    const l = await listChecksJSON(
      t,
      projectWith(t, {
        "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
        ...files,
      }),
      "--format",
      "json",
    );

    assert.deepEqual(
      applicabilityAt(l, id, "project"),
      ["applicable", ""],
      `${id} with a ${what} that is too deep`,
    );
  }
});
