// Seam A with the stand-in docker: a file that looks like a JSON Schema and is
// not compiled is named in the Limitation `schema_files_not_examined` with the
// cause, so that an unexamined schema is never silent (spec 19, ticket 19,
// P16). What the helper does with `$ref` is proven in
// internal/checks/schema_references.toolset.test.ts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const packageJSON = '{"name":"x","version":"1.0.0","private":true}\n';
const draft07 = '"$schema":"http://json-schema.org/draft-07/schema#"';

function project(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": packageJSON, ...files });
  return dir;
}

function notExamined(r: StandInRun) {
  return r.report.limitations.filter(
    (l) =>
      l.reason_code === "schema_files_not_examined" &&
      l.check_id === "schema.compile",
  );
}

const cleanAnswer = (path: string) => ({
  match: { cmd: "/jspf/schema-compile.js" },
  stdout: JSON.stringify({
    version: "8.17.1",
    schemas: [{ path, draft: "draft-07", lax: null, strict: null, remote: [] }],
  }),
});

test("schema.compile lists a schema without $schema, one with draft-03, one with the alias and one of 5 MiB, each with its cause", async (t) => {
  const dir = project(t, {
    "ok.schema.json": `{${draft07},"type":"object"}`,
    "a.schema.json": '{"type":"object"}',
    "b.schema.json":
      '{"$schema":"http://json-schema.org/draft-03/schema#","type":"object"}',
    "c.json": '{"$schema":"http://json-schema.org/schema#","type":"object"}',
    "big.json": `{${draft07},"type":"object","description":"${"x".repeat(5 << 20)}"}`,
    "e.schema.yml": "type: object\n",
    // Not schemas: the $schema of a document, a plain file, a file that is not named like a schema.
    "tsconfig.json": '{"$schema":"https://json.schemastore.org/tsconfig"}',
    "data.json": '{"type":"object"}',
    "plain.yaml": "type: object\n",
  });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"], {
    containers: [cleanAnswer("ok.schema.json")],
  });

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    notExamined(r).map((l) => [l.message, l.path]),
    [
      [
        "5 JSON Schema file(s) were not examined or not fully loaded: a.schema.json (no_schema_keyword), b.schema.json (draft_not_supported), big.json (too_large), c.json (draft_not_supported), e.schema.yml (no_schema_keyword)",
        null,
      ],
    ],
  );
  const c = r.report.checks.find((e) => e.check_id === "schema.compile");
  assert.equal(c?.status, "completed");
});

test("schema.compile names at most 20 files and counts the rest", async (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 25; i++) {
    files[`s/${String(i).padStart(2, "0")}.schema.json`] = "{}";
  }
  const dir = project(t, files);

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"]);

  assert.equal(r.code, 0, r.stderr);
  const [limitation] = notExamined(r);
  assert.ok(limitation);
  assert.ok(
    limitation.message.startsWith(
      "25 JSON Schema file(s) were not examined or not fully loaded: s/00.schema.json (no_schema_keyword), ",
    ),
    limitation.message,
  );
  assert.ok(
    limitation.message.endsWith(
      "s/19.schema.json (no_schema_keyword), and 5 more",
    ),
    limitation.message,
  );
});

test("schema.compile applies, runs no container and names the file for a project whose only schema has no $schema", async (t) => {
  const dir = project(t, { "only.schema.json": '{"type":"object"}' });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"]);

  assert.equal(r.code, 0, r.stderr);
  const c = r.report.checks.find((e) => e.check_id === "schema.compile");
  assert.equal(c?.applicability, "applicable");
  assert.equal(c.status, "completed");
  assert.deepEqual(
    notExamined(r).map((l) => l.message),
    [
      "1 JSON Schema file(s) were not examined or not fully loaded: only.schema.json (no_schema_keyword)",
    ],
  );
  assert.deepEqual(
    r.docker.lines().filter((l) => l.includes("schema-compile")),
    [],
  );
});

test("schema.compile hands the helper the files a schema reaches through $ref, and only those", async (t) => {
  const dir = project(t, {
    "order.schema.json": `{${draft07},"type":"object","properties":{"ship":{"$ref":"address.json"}}}`,
    "address.json": '{"type":"object"}',
    "unrelated.json": '{"type":"string"}',
  });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"], {
    containers: [cleanAnswer("order.schema.json")],
  });

  assert.equal(r.code, 0, r.stderr);
  const copies = [
    ...r.docker.copiedIn("schema-compile", "/jspf/input.json").values(),
  ];
  assert.equal(copies.length, 1);
  const input = JSON.parse(copies[0] ?? "") as {
    files: Record<string, unknown>;
    schemas: { path: string; references: string[] }[];
  };
  assert.deepEqual(input.files, { "address.json": { type: "object" } });
  assert.deepEqual(input.schemas[0]?.references, ["address.json"]);
  assert.deepEqual(notExamined(r), []);
});

test("schema.compile does not list a *.schema.json without $schema that a target loads through $ref, and lists the one nobody refers to", async (t) => {
  const dir = project(t, {
    "order.schema.json": `{${draft07},"type":"object","properties":{"ship":{"$ref":"address.schema.json"}}}`,
    "address.schema.json": '{"type":"object"}',
    "alone.schema.json": '{"type":"object"}',
  });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"], {
    containers: [cleanAnswer("order.schema.json")],
  });

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    notExamined(r).map((l) => l.message),
    [
      "1 JSON Schema file(s) were not examined or not fully loaded: alone.schema.json (no_schema_keyword)",
    ],
  );
});

test("schema.compile stays not applicable for a project whose JSON files name no schema", async (t) => {
  const dir = project(t, {
    "tsconfig.json": '{"$schema":"https://json.schemastore.org/tsconfig"}',
    "data.schema.txt": "{}",
  });

  const r = await standInRun(t, ["test", dir, "--only", "schema.compile"]);

  const c = r.report.checks.find((e) => e.check_id === "schema.compile");
  assert.equal(c?.applicability, "not_applicable");
  assert.deepEqual(notExamined(r), []);
});
