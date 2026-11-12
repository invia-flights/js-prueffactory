// Seam A with the stand-in docker: a YAML or JSON file that nests deeper than
// 1,000 levels is not examined by the Checks that convert or walk a parsed
// document, and the Report says so in one Limitation per Check (spec 15, P1).
// The other files of the project keep their results.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const brackets = (n: number): string => "[".repeat(n) + "]".repeat(n);

const packageJSON = '{"name":"deep","version":"1.0.0","private":true}\n';
const draft07 = '{"$schema":"http://json-schema.org/draft-07/schema#"}\n';

function project(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": packageJSON, ...files });
  return dir;
}

function tooDeepOf(r: StandInRun, id: string) {
  return r.report.limitations.filter(
    (l) => l.reason_code === "document_too_deep" && l.check_id === id,
  );
}

const ajvAnswer = (path: string) => ({
  match: { cmd: "/jspf/schema-compile.js" },
  stdout: JSON.stringify({
    version: "8.17.1",
    schemas: [
      {
        path,
        draft: "draft-07",
        lax: { kind: "compile", message: "schema is invalid" },
        strict: null,
        remote: [],
      },
    ],
  }),
});

test("schema.compile does not examine two deep files, names them in one Limitation and keeps the Findings of the other schema", async (t) => {
  const dir = project(t, {
    "schemas/user.schema.json": draft07,
    "data/deep.yaml": `$schema: https://json-schema.org/draft/2020-12/schema\nx: ${brackets(5000)}\n`,
    "data/deep.json": `{"$schema":"http://json-schema.org/draft-07/schema#","x":${brackets(5000)}}`,
    // Not schemas, so nobody claims to have left them out.
    "data/plain.yaml": brackets(5000) + "\n",
    "data/plain.json": brackets(5000),
  });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"], {
    containers: [ajvAnswer("schemas/user.schema.json")],
  });

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    tooDeepOf(r, "schema.compile").map((l) => [l.message, l.path]),
    [
      [
        "2 files nest deeper than 1,000 levels and were not examined: data/deep.json, data/deep.yaml",
        null,
      ],
    ],
  );
  const c = r.report.checks.find((e) => e.check_id === "schema.compile");
  assert.equal(c?.status, "completed");
  assert.deepEqual(
    r.report.findings
      .filter((f) => f.check_id === "schema.compile")
      .map((f) => f.locations[0]?.path),
    ["schemas/user.schema.json"],
  );
});

test("schema.compile examines a file of 1,000 levels and does not examine one of 1,001", async (t) => {
  // A schema whose last property holds the nesting: `{"$schema": ..., "x": [[...]]}`
  // is one level for the object and the brackets inside.
  const nested = (levels: number): string =>
    `{"$schema":"http://json-schema.org/draft-07/schema#","x":${brackets(levels - 1)}}\n`;
  const dir = project(t, {
    "schemas/a-1000.json": nested(1000),
    "schemas/b-1001.json": nested(1001),
  });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"], {
    containers: [ajvAnswer("schemas/a-1000.json")],
  });

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    tooDeepOf(r, "schema.compile").map((l) => l.message),
    [
      "1 files nest deeper than 1,000 levels and were not examined: schemas/b-1001.json",
    ],
  );
  assert.deepEqual(
    r.report.findings
      .filter((f) => f.check_id === "schema.compile")
      .map((f) => f.locations[0]?.path),
    ["schemas/a-1000.json"],
  );
});

const deployment =
  "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n";

test("repository.kubernetes does not hand a deep manifest to kubeconform, names it and keeps the Findings of the others", async (t) => {
  const dir = project(t, {
    "k8s/web.yaml": deployment,
    "k8s/deep.yaml": `apiVersion: v1\nkind: ConfigMap\ndata: ${brackets(5000)}\n`,
    "data/deep.yaml": brackets(5000) + "\n",
  });

  const r = await standInRun(
    t,
    ["test", dir, "--only", "repository.kubernetes"],
    {
      containers: [
        {
          match: { image: "kubeconform" },
          stdout: JSON.stringify({
            resources: [
              {
                filename: "/snapshot/k8s/web.yaml",
                kind: "Deployment",
                name: "web",
                version: "apps/v1",
                status: "statusInvalid",
                msg: "",
                validationErrors: [
                  { path: "/spec", msg: "missing property 'selector'" },
                ],
              },
            ],
          }),
        },
      ],
    },
  );

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    tooDeepOf(r, "repository.kubernetes").map((l) => [l.message, l.path]),
    [
      [
        "1 files nest deeper than 1,000 levels and were not examined: k8s/deep.yaml",
        null,
      ],
    ],
  );
  const c = r.report.checks.find((e) => e.check_id === "repository.kubernetes");
  assert.equal(c?.status, "completed");
  assert.deepEqual(
    r.report.findings
      .filter((f) => f.check_id === "repository.kubernetes")
      .map((f) => f.locations[0]?.path),
    ["k8s/web.yaml"],
  );
  const kubeconform = r.docker
    .lines()
    .filter((l) => l.includes("create") && l.includes("kubeconform"));
  assert.ok(kubeconform.length > 0, "kubeconform did not run");
  assert.ok(
    kubeconform.every((l) => !l.includes("k8s/deep.yaml")),
    "kubeconform was given the deep manifest",
  );
});

test("api.lint does not lint a deep OpenAPI file and names it in a Limitation", async (t) => {
  const dir = project(t, {
    "api/ok.yaml":
      "openapi: 3.0.3\ninfo:\n  title: ok\n  version: '1'\npaths: {}\n",
    "api/deep.yaml": `openapi: 3.0.3\ninfo:\n  title: deep\n  version: '1'\npaths: {}\nx-deep: ${brackets(5000)}\n`,
    "api/deep.json": `{"openapi":"3.0.3","x-deep":${brackets(5000)}}`,
  });

  const r = await standInRun(t, ["test", dir, "--only", "api.lint"], {
    containers: [{ match: { image: "redocly" }, stdout: "{}" }],
  });

  assert.deepEqual(
    tooDeepOf(r, "api.lint").map((l) => l.message),
    [
      "2 files nest deeper than 1,000 levels and were not examined: api/deep.json, api/deep.yaml",
    ],
  );
  const linted = r.docker
    .lines()
    .filter((l) => l.includes("create") && l.includes("redocly"));
  assert.equal(linted.length, 1, linted.join("\n"));
  assert.ok(linted[0]?.includes("ok.yaml"));
});

test("schema.compile runs no container and shows the Limitation for a project whose only schema is too deep", async (t) => {
  const dir = project(t, {
    "schema.yaml": `$schema: https://json-schema.org/draft/2020-12/schema\nx: ${brackets(5000)}\n`,
  });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"]);

  assert.equal(r.code, 0, r.stderr);
  const c = r.report.checks.find((e) => e.check_id === "schema.compile");
  assert.equal(c?.applicability, "applicable");
  assert.equal(c.status, "completed");
  assert.deepEqual(
    tooDeepOf(r, "schema.compile").map((l) => l.message),
    [
      "1 files nest deeper than 1,000 levels and were not examined: schema.yaml",
    ],
  );
  assert.deepEqual(
    r.docker.lines().filter((l) => l.includes("schema-compile")),
    [],
  );
});

test("repository.kubernetes shows the Limitation for a project whose only manifest is too deep", async (t) => {
  const dir = project(t, {
    "deep.yaml": `apiVersion: v1\nkind: ConfigMap\ndata: ${brackets(5000)}\n`,
  });

  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    "repository.kubernetes",
  ]);

  assert.equal(r.code, 0, r.stderr);
  const c = r.report.checks.find((e) => e.check_id === "repository.kubernetes");
  assert.equal(c?.applicability, "applicable");
  assert.equal(c.status, "completed");
  assert.deepEqual(
    tooDeepOf(r, "repository.kubernetes").map((l) => l.message),
    ["1 files nest deeper than 1,000 levels and were not examined: deep.yaml"],
  );
});

test("api.lint shows the Limitation for a project whose only OpenAPI file is too deep", async (t) => {
  const dir = project(t, {
    "openapi.json": `{"openapi":"3.0.3","x-deep":${brackets(5000)}}`,
  });

  const r = await standInRun(t, ["test", dir, "--only", "api.lint"]);

  assert.equal(r.code, 0, r.stderr);
  const c = r.report.checks.find((e) => e.check_id === "api.lint");
  assert.equal(c?.applicability, "applicable");
  assert.equal(c.status, "completed");
  assert.deepEqual(
    tooDeepOf(r, "api.lint").map((l) => l.message),
    [
      "1 files nest deeper than 1,000 levels and were not examined: openapi.json",
    ],
  );
});
