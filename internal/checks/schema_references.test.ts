// The references schema.compile follows on the host (spec 19, ticket 19, P8):
// which files a target reaches, and where the caps stop it. What the helper
// does with them is in schema_references.toolset.test.ts.
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { writeTree } from "./checks.testutil.ts";
import { schemaTargets } from "./schema_compile.ts";
import { maxSchemaBytes } from "./schema_drafts.ts";
import {
  type ReferenceCaps,
  resolveRef,
  schemaReferences,
} from "./schema_references.ts";

const draft07 = '"$schema":"http://json-schema.org/draft-07/schema#"';

async function reach(
  t: TestContext,
  files: Record<string, string>,
  caps?: ReferenceCaps,
  afterWrite: (dir: string) => void = () => undefined,
) {
  const dir = writeTree(t, files);
  afterWrite(dir);
  const project = discover(dir);
  const [targets] = schemaTargets(project);
  return schemaReferences(project, targets, new AbortController().signal, caps);
}

test("a reference names a project file by its path from the referring file, without fragment and query", () => {
  assert.equal(resolveRef("a.json", "b.json"), "b.json");
  assert.equal(resolveRef("s/a.json", "./b.json#/definitions/x"), "s/b.json");
  assert.equal(resolveRef("s/t/a.json", "../b.json"), "s/b.json");
  assert.equal(resolveRef("s/a.json", "my%20file.json"), "s/my file.json");
  assert.equal(resolveRef("s/a.json", "b.json?x=1"), "s/b.json");
  assert.equal(resolveRef("s/a.json", "bad%zz.json"), "s/bad%zz.json");
});

test("a reference to the same document, a URL, an absolute path or a path outside the Snapshot names no project file", () => {
  assert.equal(resolveRef("a.json", "#/definitions/x"), null);
  assert.equal(resolveRef("a.json", ""), null);
  assert.equal(resolveRef("a.json", "https://example.com/a.json"), null);
  assert.equal(resolveRef("a.json", "file:///etc/passwd"), null);
  assert.equal(resolveRef("a.json", "/etc/passwd"), null);
  assert.equal(resolveRef("s/a.json", "../../outside.json"), null);
  assert.equal(resolveRef("a.json", ".."), null);
  assert.equal(resolveRef("a.json", "."), null);
});

test("a $ref below enum, const, default and examples is data and is not followed", async (t) => {
  const refs = await reach(t, {
    "a.schema.json": `{${draft07},"enum":[{"$ref":"x.json"}],"const":{"$ref":"x.json"},"default":{"$ref":"x.json"},"examples":[{"$ref":"x.json"}]}`,
    "x.json": "{}",
  });
  assert.deepEqual(refs.targets.get("a.schema.json")?.loaded, []);
});

test("a referenced file that is no object or does not parse is not loaded", async (t) => {
  const refs = await reach(t, {
    "a.schema.json": `{${draft07},"properties":{"a":{"$ref":"list.json"},"b":{"$ref":"broken.json"},"c":{"$ref":"notes.txt"},"d":{"$ref":"comments.json"}}}`,
    "list.json": "[]",
    "broken.json": '{"a":',
    "notes.txt": "{}",
    "comments.json": '{/* c */"type":"string"}',
  });
  const mine = refs.targets.get("a.schema.json");
  // The name of a file does not matter: its text is JSON.
  assert.deepEqual(mine?.loaded, ["notes.txt"]);
  assert.equal(mine.capped, false);
});

test("a target whose references pass the cap of files names the rest as not loaded", async (t) => {
  const refs = await reach(
    t,
    {
      "a.schema.json": `{${draft07},"properties":{"a":{"$ref":"1.json"},"b":{"$ref":"2.json"},"c":{"$ref":"3.json"}}}`,
      "1.json": "{}",
      "2.json": "{}",
      "3.json": "{}",
    },
    { files: 2, bytes: 1 << 20 },
  );
  assert.deepEqual(refs.targets.get("a.schema.json"), {
    loaded: ["1.json", "2.json"],
    tooLarge: [],
    unloaded: ["3.json"],
    capped: true,
  });
});

test("a target with more too large files than the Check names to the helper is capped, so the Limitation says so", async (t) => {
  const big = "{" + " ".repeat(maxSchemaBytes + 1) + "}";
  const refs = await reach(
    t,
    {
      "a.schema.json": `{${draft07},"properties":{"a":{"$ref":"1.json"},"b":{"$ref":"2.json"},"c":{"$ref":"3.json"}}}`,
      "1.json": big,
      "2.json": big,
      "3.json": big,
    },
    { files: 200, bytes: 1 << 20, unloaded: 2 },
  );
  const mine = refs.targets.get("a.schema.json");
  assert.deepEqual(mine?.tooLarge, ["1.json", "2.json", "3.json"]);
  assert.deepEqual(mine.unloaded, ["1.json", "2.json"]);
  assert.equal(mine.capped, true);
});

test("a target with as many too large files as the Check names is not capped", async (t) => {
  const big = "{" + " ".repeat(maxSchemaBytes + 1) + "}";
  const refs = await reach(
    t,
    {
      "a.schema.json": `{${draft07},"properties":{"a":{"$ref":"1.json"},"b":{"$ref":"2.json"}}}`,
      "1.json": big,
      "2.json": big,
    },
    { files: 200, bytes: 1 << 20, unloaded: 2 },
  );
  assert.equal(refs.targets.get("a.schema.json")?.capped, false);
});

test("files of all targets together stay within the cap of bytes", async (t) => {
  const refs = await reach(
    t,
    {
      "a.schema.json": `{${draft07},"properties":{"a":{"$ref":"1.json"},"b":{"$ref":"2.json"}}}`,
      "1.json": '{"type":"string"}',
      "2.json": '{"type":"string"}',
    },
    { files: 200, bytes: 20 },
  );
  const mine = refs.targets.get("a.schema.json");
  assert.deepEqual(mine?.loaded, ["1.json"]);
  assert.deepEqual(mine.unloaded, ["2.json"]);
  assert.equal(mine.capped, true);
});

test("a file two targets reach is read once and a target that is reached is not copied", async (t) => {
  const refs = await reach(t, {
    "a.schema.json": `{${draft07},"properties":{"x":{"$ref":"shared.json"},"o":{"$ref":"b.schema.json"}}}`,
    "b.schema.json": `{${draft07},"properties":{"x":{"$ref":"shared.json"}}}`,
    "shared.json": '{"type":"string"}',
  });
  assert.deepEqual([...refs.files.keys()], ["shared.json"]);
  assert.deepEqual(refs.targets.get("a.schema.json")?.loaded, [
    "shared.json",
    "b.schema.json",
  ]);
  assert.deepEqual(refs.targets.get("b.schema.json")?.loaded, ["shared.json"]);
});

test("a link to a file is not followed", async (t) => {
  const refs = await reach(
    t,
    {
      "a.schema.json": `{${draft07},"properties":{"x":{"$ref":"alias.json"}}}`,
      "real.json": "{}",
    },
    undefined,
    (dir) => {
      symlinkSync("real.json", join(dir, "alias.json"));
    },
  );
  assert.deepEqual(refs.targets.get("a.schema.json")?.loaded, []);
});

test("a link to a file outside the Snapshot is not followed and its content is not read", async (t) => {
  const outside = writeTree(t, { "secret.json": '{"type":"string"}' });
  const refs = await reach(
    t,
    {
      "a.schema.json": `{${draft07},"properties":{"x":{"$ref":"out.json"}}}`,
    },
    undefined,
    (dir) => {
      symlinkSync(join(outside, "secret.json"), join(dir, "out.json"));
    },
  );
  assert.deepEqual(refs.targets.get("a.schema.json")?.loaded, []);
  assert.deepEqual([...refs.files.keys()], []);
});

test("a schema with many references is followed in one pass and stops when the signal ends", async (t) => {
  const many: Record<string, string> = {};
  const props: string[] = [];
  for (let i = 0; i < 50000; i++) {
    props.push(`"p${String(i)}":{"$ref":"missing/${String(i)}.json"}`);
  }
  many["a.schema.json"] = `{${draft07},"properties":{${props.join(",")}}}`;
  const dir = writeTree(t, many);
  const project = discover(dir);
  const [targets] = schemaTargets(project);

  const refs = await schemaReferences(
    project,
    targets,
    new AbortController().signal,
  );
  assert.deepEqual(refs.targets.get("a.schema.json")?.loaded, []);

  const stop = new AbortController();
  stop.abort();
  await assert.rejects(schemaReferences(project, targets, stop.signal));
});
