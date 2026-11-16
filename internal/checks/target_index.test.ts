// The target index (spec 15, P10): one read and one analysis per file for the
// length of a Run, and nothing kept when it ends.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { impl, projectContext, tempDir, tree } from "./checks.testutil.ts";
import { Input } from "./input.ts";
import { kubernetesManifests } from "./kubernetes_manifests.ts";
import { openAPITargets } from "./repo_targets.ts";
import { schemaTargets } from "./schema_compile.ts";
import { heldFiles, releaseTargetIndex, targetIndex } from "./target_index.ts";
import { countIndexWork, mostWork } from "./target_index.testutil.ts";

const files: Record<string, string> = {
  "package.json": '{"name":"x"}',
  "schemas/user.schema.json":
    '{"$schema":"http://json-schema.org/draft-07/schema#"}',
  "api/openapi.yaml": "openapi: 3.0.3\npaths: {}\n",
  "k8s/deploy.yaml": "apiVersion: v1\nkind: ConfigMap\n",
  "config/broken.yaml": "key: [unclosed\n",
};

test("the four Checks ask whether they apply, then the native ones run: one read and one analysis per file", async (t) => {
  const proj = tree(t, files);
  const ctx = projectContext(proj);
  const work = countIndexWork(t);

  for (const id of [
    "schema.compile",
    "api.lint",
    "repository.kubernetes",
    "artifacts.structured",
  ]) {
    assert.equal(impl(id).applicability(proj, ctx)[0], "applicable", id);
  }
  schemaTargets(proj);
  openAPITargets(proj);
  kubernetesManifests(proj);
  const res = await impl("artifacts.structured").run(
    new AbortController().signal,
    new Input({
      project: proj,
      context: ctx,
      originalPath: proj.root,
      snapshotDir: proj.root,
    }),
  );

  assert.deepEqual(
    (res.findings ?? []).map((f) => f.locations[0]?.path),
    ["config/broken.yaml"],
  );
  assert.equal(work.reads.size, Object.keys(files).length);
  assert.equal(mostWork(work.reads), 1);
  assert.equal(mostWork(work.analyses), 1);
});

test("a released index holds nothing, and the next question starts a new one", (t) => {
  const proj = tree(t, files);
  const work = countIndexWork(t);
  const before = heldFiles();

  schemaTargets(proj);
  assert.equal(heldFiles(), before + 5, "the five YAML and JSON files");
  releaseTargetIndex(proj);
  assert.equal(heldFiles(), before);
  schemaTargets(proj);
  releaseTargetIndex(proj);

  assert.equal(mostWork(work.reads), 2);
});

test("two projects, also of one folder, have two indexes", (t) => {
  const first = tree(t, files);
  const second = discover(first.root);

  assert.notEqual(targetIndex(first), targetIndex(second));
  assert.equal(targetIndex(first), targetIndex(first));
});

test("the view of a project that the engine makes for the test files shares its index", (t) => {
  const proj = tree(t, files);
  const view = Object.assign(
    Object.create(Object.getPrototypeOf(proj) as object) as typeof proj,
    proj,
  );

  assert.equal(targetIndex(view), targetIndex(proj));
});

test("a link out of the project, a folder and a missing file get their own answer, a link inside is followed", (t) => {
  const proj = tree(t, { "real.yaml": "a: 1\n" });
  const outside = join(tempDir(t), "outside.yaml");
  writeFileSync(outside, "a: 1\n");
  symlinkSync(outside, join(proj.root, "out-link.yaml"));
  symlinkSync("real.yaml", join(proj.root, "link.yaml"));
  mkdirSync(join(proj.root, "dir.yaml"));
  const index = targetIndex(proj);

  assert.equal(index.file("real.yaml").kind, "read");
  assert.equal(index.file("link.yaml").kind, "read");
  assert.equal(index.file("out-link.yaml").kind, "not_regular");
  assert.equal(index.file("dir.yaml").kind, "not_regular");
  const missing = index.file("gone.yaml");
  assert.ok(missing.kind === "unreadable");
  // The cause is told without the path of the host.
  assert.equal(missing.message, "no such file or directory");
  releaseTargetIndex(proj);
});

// Spec 19, finding N5: the port reads a scalar and a key as yaml.v3 does, and
// the JSON of a YAML schema that the compile helper gets follows. A timestamp
// is written as Go prints a time.Time, also when two spaces separate date and
// time; a tab does not make a timestamp. A key -0.0 keeps its sign, and 0.0
// and -0.0 are one key whose name is the sign of the last one.
test("the JSON of a YAML schema holds a timestamp as Go prints it and a float key with its sign", (t) => {
  const draft = "$schema: http://json-schema.org/draft-07/schema#\n";
  const proj = tree(t, {
    "times.yaml": `${draft}examples:\n  - 2001-12-14  21:59:43\n  - 2001-12-14 21:59:43\n  - 2001-12-14 \t21:59:43\n`,
    "keys.yaml": `{"$schema": "http://json-schema.org/draft-07/schema#", 0.0: a, -0.0: b, 1: c, 0x1: d}\n`,
  });
  const index = targetIndex(proj);
  const json = (rel: string): string =>
    Buffer.from(index.schemaJson(rel)).toString("utf8");

  assert.equal(
    json("times.yaml"),
    '{"$schema":"http://json-schema.org/draft-07/schema#","examples":["2001-12-14 21:59:43 +0000 UTC","2001-12-14 21:59:43 +0000 UTC","2001-12-14 \\t21:59:43"]}',
  );
  assert.equal(
    json("keys.yaml"),
    '{"$schema":"http://json-schema.org/draft-07/schema#","-0":"b","1":"d"}',
  );
  releaseTargetIndex(proj);
});

test("the index holds JSON and YAML files only", (t) => {
  const proj = tree(t, { "a.txt": "x" });

  assert.throws(() => targetIndex(proj).file("a.txt"), /JSON and YAML/);
});

// Spec 18, P2: a .jsonc file is a target of artifacts.structured only. The
// readers of the other Checks read .json files.
test("a .jsonc file is read by the index, and is neither a schema nor an OpenAPI file", (t) => {
  const proj = tree(t, {
    "package.json": '{"name":"x"}',
    "api.jsonc": '{"openapi": "3.0.3", "paths": {}}',
    "schema.jsonc": '{"$schema":"http://json-schema.org/draft-07/schema#"}',
    "broken.jsonc": '{"a": ',
  });

  assert.deepEqual(schemaTargets(proj), [[], [], [], [], []]);
  assert.deepEqual(openAPITargets(proj), []);
  const facts = targetIndex(proj).file("broken.jsonc");
  assert.equal(facts.kind, "read");
  assert.equal(facts.parseError?.rule, "invalid-json");
});
