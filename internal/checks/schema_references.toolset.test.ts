// schema.compile follows `$ref` to files of the project and says which schemas
// it did not examine (spec 19, ticket 19, P8 and P16): js/schema-compile.js
// executed on the host with the toolset's Ajv at the pinned version, no
// Docker, with the references the Check found. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";
import "./all.ts";
import { projectContext, writeTree } from "./checks.testutil.ts";
import { Input } from "./input.ts";
import {
  interpretSchemaCompile,
  parseSchemaCompileOutput,
  schemaHelperInput,
  schemaTargets,
} from "./schema_compile.ts";
import { schemaReferences } from "./schema_references.ts";

const draft07 = '"$schema":"http://json-schema.org/draft-07/schema#"';

/** compileTree finds the references of a project, runs the helper and interprets its answer. */
async function compileTree(
  t: TestContext,
  files: Record<string, string | Uint8Array>,
  afterWrite: (dir: string) => void = () => undefined,
) {
  const dir = writeTree(t, files);
  afterWrite(dir);
  const project = discover(dir);
  const input = new Input({
    project,
    context: projectContext(project),
    originalPath: "/original",
    snapshotDir: dir,
  });
  const [targets] = schemaTargets(project);
  const refs = await schemaReferences(
    project,
    targets,
    new AbortController().signal,
  );
  const document = JSON.parse(schemaHelperInput(targets, refs).toString()) as {
    modules: string;
  };
  document.modules = toolsetModules();
  const answer = runHelper(t, "schema-compile.js", JSON.stringify(document));
  assert.equal(answer.status, 0, answer.stderr);
  const out = parseSchemaCompileOutput(answer.stdout, targets.length);
  const res = interpretSchemaCompile(input, out, refs);
  const by = new Map(out.schemas.map((s) => [s.path, s]));
  return { out, refs, res, by };
}

test("a schema compiles when its $ref points at a sibling file without $schema", async (t) => {
  const { by, res } = await compileTree(t, {
    "order.schema.json": `{${draft07},"type":"object","properties":{"ship":{"$ref":"address.json"}}}`,
    "address.json":
      '{"type":"object","properties":{"street":{"type":"string"}}}',
  });
  const order = by.get("order.schema.json");
  assert.deepEqual(
    [order?.lax, order?.strict, order?.remote],
    [null, null, []],
  );
  assert.equal(res.findings, undefined);
  assert.equal(res.limitations, undefined);
});

test("references are followed through folders, YAML files, fragments and a chain, and a ring of references ends", async (t) => {
  const { by, res, refs } = await compileTree(t, {
    "schemas/order.schema.json": `{${draft07},"type":"object","properties":{"a":{"$ref":"parts/a.json#/definitions/x"},"b":{"$ref":"parts/b.yaml"},"c":{"$ref":"../shared/c.json"}}}`,
    "schemas/parts/a.json": '{"definitions":{"x":{"$ref":"ring.json"}}}',
    "schemas/parts/b.yaml":
      "type: object\nproperties:\n  d:\n    $ref: ./d.json\n",
    "schemas/parts/d.json": '{"type":"string"}',
    "schemas/parts/ring.json":
      '{"type":"object","properties":{"back":{"$ref":"a.json"}}}',
    "shared/c.json": '{"type":"integer"}',
  });
  assert.equal(by.get("schemas/order.schema.json")?.lax, null);
  assert.deepEqual(
    [...(refs.targets.get("schemas/order.schema.json")?.loaded ?? [])].sort(),
    [
      "schemas/parts/a.json",
      "schemas/parts/b.yaml",
      "schemas/parts/d.json",
      "schemas/parts/ring.json",
      "shared/c.json",
    ],
  );
  assert.equal(res.findings, undefined);
});

test("a reference without a file in the Snapshot stays unresolved-ref: a missing file, a link, a folder and a path that leaves it", async (t) => {
  const { by, res } = await compileTree(
    t,
    {
      "missing.schema.json": `{${draft07},"type":"object","properties":{"a":{"$ref":"nothing.json"}}}`,
      "link.schema.json": `{${draft07},"type":"object","properties":{"a":{"$ref":"alias.json"}}}`,
      "real.json": '{"type":"string"}',
      "folder.schema.json": `{${draft07},"type":"object","properties":{"a":{"$ref":"somewhere.json"}}}`,
      "somewhere.json/x": "",
      "deep/out.schema.json": `{${draft07},"type":"object","properties":{"a":{"$ref":"../../outside.json"}}}`,
    },
    (dir) => {
      symlinkSync("real.json", join(dir, "alias.json"));
    },
  );
  for (const p of [
    "missing.schema.json",
    "link.schema.json",
    "folder.schema.json",
    "deep/out.schema.json",
  ]) {
    assert.equal(by.get(p)?.lax?.kind, "unresolved-ref", p);
  }
  assert.equal((res.findings ?? []).length, 4);
});

test("a referenced file of more than 4 MiB is not loaded, and the Limitation names it with too_large", async (t) => {
  const big = `{"type":"object","description":"${"x".repeat((4 << 20) + 10)}"}`;
  const { by, res } = await compileTree(t, {
    "order.schema.json": `{${draft07},"type":"object","properties":{"a":{"$ref":"big.json"},"b":{"$ref":"small.json"}}}`,
    "big.json": big,
    "small.json": '{"type":"string"}',
  });
  assert.equal(by.get("order.schema.json")?.lax, null);
  assert.equal(res.findings, undefined);
  assert.deepEqual(
    (res.limitations ?? []).map((l) => [l.reason_code, l.message]),
    [
      [
        "schema_files_not_examined",
        "1 JSON Schema file(s) were not examined or not fully loaded: big.json (too_large)",
      ],
    ],
  );
  assert.equal(res.status, "partial");
});

test("a chain of 201 referenced files loads 200 and the Limitation names the target with too_many_references", async (t) => {
  const files: Record<string, string> = {
    "chain.schema.json": `{${draft07},"type":"object","properties":{"next":{"$ref":"r000.json"}}}`,
  };
  for (let i = 0; i <= 200; i++) {
    const name = `r${String(i).padStart(3, "0")}`;
    files[`${name}.json`] =
      i < 200
        ? `{"type":"object","properties":{"next":{"$ref":"r${String(i + 1).padStart(3, "0")}.json"}}}`
        : '{"type":"string"}';
  }
  const { by, res, refs } = await compileTree(t, files);
  assert.equal(by.get("chain.schema.json")?.lax, null);
  const mine = refs.targets.get("chain.schema.json");
  assert.equal(mine?.loaded.length, 200);
  assert.deepEqual(mine.unloaded, ["r200.json"]);
  assert.deepEqual(
    (res.limitations ?? []).map((l) => [l.reason_code, l.message]),
    [
      [
        "schema_files_not_examined",
        "1 JSON Schema file(s) were not examined or not fully loaded: chain.schema.json (too_many_references)",
      ],
    ],
  );
  assert.deepEqual(
    [res.status, res.reasonCode],
    ["partial", "schema_files_not_examined"],
  );
});

test("a chain of 200 referenced files loads all of them and says nothing", async (t) => {
  const files: Record<string, string> = {
    "chain.schema.json": `{${draft07},"type":"object","properties":{"next":{"$ref":"r000.json"}}}`,
  };
  for (let i = 0; i < 200; i++) {
    const name = `r${String(i).padStart(3, "0")}`;
    files[`${name}.json`] =
      i < 199
        ? `{"type":"object","properties":{"next":{"$ref":"r${String(i + 1).padStart(3, "0")}.json"}}}`
        : '{"type":"string"}';
  }
  const { res, refs } = await compileTree(t, files);
  assert.equal(refs.targets.get("chain.schema.json")?.loaded.length, 200);
  assert.equal(res.limitations, undefined);
  assert.equal(res.status, "completed");
});

test("a referenced file with a draft of its own is a schema of the referring file's draft", async (t) => {
  const { by } = await compileTree(t, {
    "order.schema.json": `{${draft07},"type":"object","properties":{"a":{"$ref":"old.json"}}}`,
    "old.json":
      '{"$schema":"http://json-schema.org/draft-03/schema#","type":"string"}',
  });
  assert.equal(by.get("order.schema.json")?.lax, null);
});
