// schema.compile: js/schema-compile.js executed on the host with the toolset's
// Ajv at the pinned version, no Docker. The answer goes through the reader the
// Run uses and the Check's interpretation. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";
import { npmTool } from "../toolset/npmtools.ts";
import "./all.ts";
import { discover } from "../discovery/discovery.ts";
import { projectContext, writeTree } from "./checks.testutil.ts";
import { Input } from "./input.ts";
import {
  interpretSchemaCompile,
  parseSchemaCompileOutput,
  schemaHelperInput,
  schemaTargets,
} from "./schema_compile.ts";

const bom = String.fromCharCode(0xfeff);
const draft07 = '"$schema":"http://json-schema.org/draft-07/schema#"';

test("the helper answers for a valid schema, a schema that does not compile and a schema with a missing reference, and the real reader reads each answer", (t) => {
  const dir = writeTree(t, {
    "schemas/valid.json": `{${draft07},"type":"object","properties":{"name":{"type":"string"}}}`,
    "schemas/broken.json": `{${draft07},"type":"strng"}`,
    "schemas/missing-ref.json": `{${draft07},"properties":{"owner":{"$ref":"./owner.json"}}}`,
  });
  const project = discover(dir);
  const input = new Input({
    project,
    context: projectContext(project),
    originalPath: "/original",
    snapshotDir: dir,
  });
  const [targets] = schemaTargets(input.project);
  assert.equal(targets.length, 3);
  // The Run names the toolset's folder in the container; here it is the install.
  const document = JSON.parse(schemaHelperInput(targets).toString()) as {
    modules: string;
  };
  document.modules = toolsetModules();

  const answer = runHelper(t, "schema-compile.js", JSON.stringify(document));
  assert.equal(answer.status, 0, answer.stderr);
  const out = parseSchemaCompileOutput(answer.stdout, targets.length);

  assert.equal(out.version, npmTool("ajv")?.version, "the pinned Ajv");
  const by = new Map(out.schemas.map((s) => [s.path, s]));
  const valid = by.get("schemas/valid.json");
  assert.deepEqual(
    [valid?.lax, valid?.strict, valid?.remote],
    [null, null, []],
  );
  const broken = by.get("schemas/broken.json");
  assert.equal(broken?.lax?.kind, "invalid-schema");
  assert.match(broken.lax.message, /schema is invalid/);
  const missing = by.get("schemas/missing-ref.json");
  assert.equal(missing?.lax?.kind, "unresolved-ref");
  assert.match(missing.lax.message, /owner\.json/);

  // The Check turns the answers into Findings: one per failing schema.
  const res = interpretSchemaCompile(input, out);
  assert.deepEqual(
    (res.findings ?? []).map((f) => [f.locations[0]?.path, f.rule_id]).sort(),
    [
      ["schemas/broken.json", "invalid-schema"],
      ["schemas/missing-ref.json", "unresolved-ref"],
    ],
  );
});

// Spec 19, ticket 17 (P14): a schema file that starts with a byte order mark
// is a target and compiles; the helper also reads its own input when that
// begins with a mark.
test("a schema file with a byte order mark compiles, and the helper reads an input that begins with a mark", (t) => {
  const dir = writeTree(t, {
    "schemas/bom.json": bom + `{${draft07},"type":"object"}`,
    "schemas/bom-broken.json": bom + `{${draft07},"type":"strng"}`,
    "schemas/bom.yaml":
      bom + "$schema: http://json-schema.org/draft-07/schema#\ntype: object\n",
  });
  const project = discover(dir);
  const input = new Input({
    project,
    context: projectContext(project),
    originalPath: "/original",
    snapshotDir: dir,
  });
  const [targets] = schemaTargets(input.project);
  assert.deepEqual(
    targets.map((s) => s.path),
    ["schemas/bom-broken.json", "schemas/bom.json", "schemas/bom.yaml"],
  );
  const document = JSON.parse(schemaHelperInput(targets).toString()) as {
    modules: string;
  };
  document.modules = toolsetModules();

  const answer = runHelper(
    t,
    "schema-compile.js",
    "﻿" + JSON.stringify(document),
  );
  assert.equal(answer.status, 0, answer.stderr);
  const out = parseSchemaCompileOutput(answer.stdout, targets.length);
  const by = new Map(out.schemas.map((s) => [s.path, s]));
  assert.deepEqual(
    [
      by.get("schemas/bom.json")?.lax,
      by.get("schemas/bom.yaml")?.lax,
      by.get("schemas/bom-broken.json")?.lax?.kind,
    ],
    [null, null, "invalid-schema"],
  );
});
