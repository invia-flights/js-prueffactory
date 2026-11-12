import assert from "node:assert/strict";
import { test } from "node:test";

import {
  jsonTooDeep,
  maxDocumentDepth,
  nodesTooDeep,
  tooDeepLimitation,
  yamlTooDeep,
} from "./document_depth.ts";
import { tree } from "./checks.testutil.ts";
import { yamlDocuments } from "./kubernetes_manifests.ts";
import { schemaTargets } from "./schema_compile.ts";

const brackets = (n: number): string => "[".repeat(n) + "]".repeat(n);
const bytes = (s: string): Uint8Array => Buffer.from(s);

test("the depth limit is 1,000 levels", () => {
  assert.equal(maxDocumentDepth, 1000);
});

test("a JSON text of 1,000 levels is examined and one of 1,001 is not", () => {
  assert.equal(jsonTooDeep(bytes(brackets(1000))), false);
  assert.equal(jsonTooDeep(bytes(brackets(1001))), true);
  const objects = (n: number) => '{"a":'.repeat(n) + "1" + "}".repeat(n);
  assert.equal(jsonTooDeep(bytes(objects(1000))), false);
  assert.equal(jsonTooDeep(bytes(objects(1001))), true);
});

test("brackets inside strings and closed levels do not count as depth", () => {
  const inString = JSON.stringify(["[".repeat(5000), '\\"['.repeat(5000)]);
  const siblings = "[" + "[],".repeat(5000) + "[]]";

  assert.equal(jsonTooDeep(bytes(inString)), false);
  assert.equal(jsonTooDeep(bytes(siblings)), false);
});

test("a YAML file of 1,000 levels is examined and one of 1,001 is not", () => {
  assert.equal(yamlTooDeep(bytes(brackets(1000) + "\n")), false);
  assert.equal(yamlTooDeep(bytes(brackets(1001) + "\n")), true);
  const block = (n: number) =>
    Array.from({ length: n }, (_, i) => " ".repeat(i) + "a:\n").join("") +
    " ".repeat(n) +
    "1\n";
  assert.equal(yamlTooDeep(bytes(block(1000))), false);
  assert.equal(yamlTooDeep(bytes(block(1001))), true);
});

test("a later document of a stream counts, and a document that does not parse does not", () => {
  const second = "a: 1\n---\n" + brackets(1001) + "\n";
  assert.equal(nodesTooDeep(yamlDocuments(bytes(second))), true);
  const broken = brackets(5) + "\n---\n[\n";
  assert.equal(yamlTooDeep(bytes(broken)), false);
});

test("aliases are not followed", () => {
  const anchors = "a: &x [[[[1]]]]\n" + "b: *x\n".repeat(2000);

  assert.equal(yamlTooDeep(bytes(anchors)), false);
});

test("the Limitation counts the files and names them", () => {
  assert.deepEqual(tooDeepLimitation("schema.compile", []), []);
  assert.deepEqual(
    tooDeepLimitation("schema.compile", ["a.yaml", "b/c.json"]),
    [
      {
        reason_code: "document_too_deep",
        message:
          "2 files nest deeper than 1,000 levels and were not examined: a.yaml, b/c.json",
        check_id: "schema.compile",
        path: null,
      },
    ],
  );
});

test("the Limitation lists at most 20 paths and says how many more", () => {
  const paths = Array.from({ length: 25 }, (_, i) => `d/${String(i)}.yaml`);

  const message =
    tooDeepLimitation("repository.kubernetes", paths)[0]?.message ?? "";

  assert.ok(
    message.startsWith(
      "25 files nest deeper than 1,000 levels and were not examined: d/0.yaml,",
    ),
  );
  assert.ok(message.endsWith(", d/19.yaml, and 5 more"), message);
});

test("the schema targets leave a deep file out wherever it lies, Test data included, and keep the others", (t) => {
  const draft07 = '{"$schema":"http://json-schema.org/draft-07/schema#"}';
  const proj = tree(t, {
    "schema.json": draft07,
    "deep.yaml": `$schema: https://json-schema.org/draft/2020-12/schema\nx: ${brackets(1001)}\n`,
    "test/fixtures/deep.json": `{"$schema":"http://json-schema.org/draft-07/schema#","x":${brackets(1001)}}`,
    "test/fixtures/fine.yaml": `$schema: https://json-schema.org/draft/2020-12/schema\nx: ${brackets(998)}\n`,
    // Not a schema: nothing is said about it.
    "plain.yaml": brackets(1001) + "\n",
    // Not read at all: below node_modules.
    "node_modules/x/deep.yaml": brackets(1001) + "\n",
  });

  const [targets, over, tooDeep] = schemaTargets(proj);

  assert.deepEqual(
    targets.map((x) => x.path),
    ["schema.json", "test/fixtures/fine.yaml"],
  );
  assert.deepEqual(over, []);
  assert.deepEqual(tooDeep, ["deep.yaml", "test/fixtures/deep.json"]);
});
