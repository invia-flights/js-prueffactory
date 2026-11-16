// Seam A with the stand-in docker: a whole Run reads and parses each YAML and
// JSON file once for the target questions of schema.compile, api.lint,
// repository.kubernetes and artifacts.structured, however often those Checks
// ask (spec 15, P10): to decide whether they apply, and again to run.
import assert from "node:assert/strict";
import { test } from "node:test";

import { countIndexWork, mostWork } from "../checks/target_index.testutil.ts";
import { heldFiles } from "../checks/target_index.ts";
import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const four = [
  "schema.compile",
  "api.lint",
  "repository.kubernetes",
  "artifacts.structured",
];

const files: Record<string, string> = {
  "package.json": '{"name":"x","version":"1.0.0","private":true}\n',
  "schemas/user.schema.json": JSON.stringify({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
  }),
  "schemas/other.schema.yaml":
    "$schema: https://json-schema.org/draft/2020-12/schema\ntype: object\n",
  "k8s/deploy.yaml":
    "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n",
  "api/openapi.yaml":
    "openapi: 3.0.3\ninfo:\n  title: demo\n  version: '1'\npaths: {}\n",
  "api/fragment.yaml": "openapi: 3.0.3\ninfo:\n  title: demo\n  version: '1'\n",
  "api/swagger.json": '{"swagger":"2.0","paths":{}}',
  "config/broken.yaml": "key: [unclosed\n",
  "config/plain.yaml": "name: demo\n",
};

test("a Run reads and parses each YAML and JSON file once for the four Checks, and holds nothing when it ends", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, files);
  const work = countIndexWork(t);

  const r = await standInRun(t, ["test", dir, "--only", four.join(",")]);

  for (const id of four) {
    assert.ok(
      r.report.checks.some((c) => c.check_id === id),
      `${id} is not in the Report: ${r.stderr}`,
    );
  }
  assert.equal(work.reads.size, Object.keys(files).length);
  assert.equal(mostWork(work.reads), 1);
  assert.equal(mostWork(work.analyses), 1);
  assert.equal(heldFiles(), 0);
});
