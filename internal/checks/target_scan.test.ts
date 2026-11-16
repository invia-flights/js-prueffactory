// The scan before the Checks are asked (spec 15, ticket 09): the target index
// holds the answers the synchronous applicability functions look up.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { openAPITargets, shellTargets } from "./repo_targets.ts";
import { schemaTargets } from "./schema_compile.ts";
import { countIndexWork, mostWork } from "./target_index.testutil.ts";
import { heldFiles, releaseTargetIndex } from "./target_index.ts";
import { scanTargets } from "./target_scan.ts";

const files = {
  "package.json": '{"name":"demo"}',
  "api/openapi.yaml":
    "openapi: 3.0.3\ninfo: {title: t, version: '1'}\npaths: {}\n",
  "schemas/user.json":
    '{"$schema":"https://json-schema.org/draft/2020-12/schema"}',
  "scripts/deploy": "#!/usr/bin/env bash\necho hi\n",
  "scripts/build.sh": "echo build\n",
  "src/index.js": "export {};\n",
};

test("after the scan, the target scans find their answers in the index: no JSON or YAML file is read again", async (t) => {
  const root = tempDir(t);
  writeFiles(root, files);
  const p = discover(root);
  const work = countIndexWork(t);
  t.after(() => {
    releaseTargetIndex(p);
  });

  await scanTargets(p, new AbortController().signal);
  const read = work.reads.size;
  assert.equal(read, 3, "package.json, openapi.yaml and user.json");

  assert.deepEqual(
    openAPITargets(p).map((x) => x.path),
    ["api/openapi.yaml"],
  );
  assert.deepEqual(
    schemaTargets(p)[0].map((x) => x.path),
    ["schemas/user.json"],
  );
  assert.equal(work.reads.size, read);
  assert.equal(mostWork(work.reads), 1);
});

test("after the scan, the shell scripts are known from the first bytes read by the scan", async (t) => {
  const root = tempDir(t);
  writeFiles(root, files);
  const p = discover(root);
  t.after(() => {
    releaseTargetIndex(p);
  });

  await scanTargets(p, new AbortController().signal);
  // The scripts are gone from the disk: only the scan has seen them.
  rmSync(join(root, "scripts"), { recursive: true });

  assert.deepEqual(shellTargets(p), [
    { path: "scripts/build.sh", dialect: "sh" },
    { path: "scripts/deploy", dialect: "bash" },
  ]);
});

test("a scan of a signal that has ended rejects with context canceled and the index is released without a trace", async (t) => {
  const root = tempDir(t);
  writeFiles(root, files);
  const p = discover(root);
  const ctl = new AbortController();
  ctl.abort();

  await assert.rejects(scanTargets(p, ctl.signal), {
    message: "context canceled",
  });

  releaseTargetIndex(p);
  assert.equal(heldFiles(), 0);
});
