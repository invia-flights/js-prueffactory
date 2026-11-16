// Seam A with the stand-in docker: repository.gitlab-ci and the spec header
// (spec 18, P5 and P4's inputs). The header is not checked against the editor
// schema, which is wrong for inputs without a type: only spec.inputs must be a
// mapping. A scalar that holds $[[ is not checked against the schema, because
// the tool does not resolve inputs, and the file gets the Limitation
// gitlab_ci_inputs_not_resolved once. The message of gitlab-ci.schema says
// what was checked and no longer what GitLab does.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import {
  findingsOf,
  fullReport,
  limitationsOf,
  type FullReport,
} from "./repository.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const gitlabCI = "repository.gitlab-ci";
const inputsNotResolved = "gitlab_ci_inputs_not_resolved";
const packageJSON = '{"name":"ci","version":"1.0.0","private":true}\n';
const newSentence =
  "The file does not match the GitLab CI schema that editors use (version 18.5.0).";

async function report(
  t: TestContext,
  files: Record<string, string>,
): Promise<FullReport> {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": packageJSON, ...files });
  const r = await standInRun(t, ["test", dir, "--only", gitlabCI]);
  assert.equal(r.code, 0, r.stderr);
  return fullReport(r);
}

const job = "---\nbuild:\n  script: make\n";

// The examples of GitLab's documentation of `spec: inputs` (a default, options,
// a type, a description, a regex), and the form the editor schema rejects.
const documented: Record<string, string> = {
  "a default without a type": `spec:
  inputs:
    stage:
      default: build
`,
  options: `spec:
  inputs:
    environment:
      options: ['staging', 'production']
      default: staging
`,
  "a type": `spec:
  inputs:
    count:
      type: number
`,
  "a description": `spec:
  inputs:
    region:
      description: The region to deploy to
      default: eu
`,
  "a regex": `spec:
  inputs:
    version:
      type: string
      regex: ^v\\d\\.\\d+(\\.\\d+)?$
`,
  "an input without a setting": `spec:
  inputs:
    flavour:
`,
};

test("a header written the way GitLab documents it has no Finding and no Limitation", async (t) => {
  for (const [name, header] of Object.entries(documented)) {
    const s = await report(t, { ".gitlab-ci.yml": header + job });
    assert.deepEqual(findingsOf(s, gitlabCI), [], name);
    assert.deepEqual(limitationsOf(s, gitlabCI), [], name);
  }
});

test("the header of a local include is not checked against the schema either", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": "include:\n  - local: ci/base.yml\n",
    "ci/base.yml": `${documented["a default without a type"] ?? ""}---\n.base:\n  image: node:24\n`,
  });
  assert.deepEqual(findingsOf(s, gitlabCI), []);
});

test("a header whose spec.inputs is a list is one Finding that says it must be a mapping", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `spec:
  inputs:
    - stage
${job}`,
  });

  const found = findingsOf(s, gitlabCI);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.rule_id, "gitlab-ci.schema");
  assert.equal(found[0].severity, "error");
  assert.equal(found[0].gate, false);
  assert.equal(found[0].locations[0]?.start?.line, 2);
  assert.ok(found[0].message.includes("spec.inputs must be a mapping"));
  assert.ok(!found[0].message.includes("GitLab rejects"), found[0].message);
});

test("values that hold $[[ are not checked against the schema and the file gets the Limitation once", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${documented["a type"] ?? ""}---
build:
  stage: $[[ inputs.stage ]]
  parallel: $[[ inputs.count ]]
  script: make
other:
  retry: $[[ inputs.count ]]
  script: make
`,
  });

  assert.deepEqual(findingsOf(s, gitlabCI), []);
  const l = limitationsOf(s, gitlabCI);
  assert.equal(l.length, 1, JSON.stringify(l));
  assert.equal(l[0]?.reason_code, inputsNotResolved);
  assert.equal(l[0].path, ".gitlab-ci.yml");
  assert.ok(l[0].message.includes(".gitlab-ci.yml"), l[0].message);
});

test("each file with inputs in a value gets its own Limitation", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${documented["a type"] ?? ""}---
include:
  - local: ci/base.yml
build:
  parallel: $[[ inputs.count ]]
  script: make
`,
    "ci/base.yml": `${documented["a type"] ?? ""}---
.base:
  retry: $[[ inputs.count ]]
`,
  });

  assert.deepEqual(findingsOf(s, gitlabCI), []);
  assert.deepEqual(
    limitationsOf(s, gitlabCI)
      .map((l) => [l.reason_code, l.path])
      .sort(),
    [
      [inputsNotResolved, ".gitlab-ci.yml"],
      [inputsNotResolved, "ci/base.yml"],
    ],
  );
});

test("a real schema violation in a file with a header is still reported, with the editor schema's version", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${documented["a type"] ?? ""}---
build:
  script: make
  parallel: $[[ inputs.count ]]
  retry: lots
`,
  });

  const found = findingsOf(s, gitlabCI);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.rule_id, "gitlab-ci.schema");
  assert.equal(found[0].severity, "error");
  assert.equal(found[0].locations[0]?.start?.line, 9);
  assert.equal(found[0].message, newSentence);
  assert.equal(limitationsOf(s, gitlabCI).length, 1);
});

test("without a header, $[[ is not read as an input: the value is checked and there is no Limitation", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": "build:\n  script: make\n  retry: $[[ inputs.count ]]\n",
  });

  const found = findingsOf(s, gitlabCI);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.message, newSentence);
  assert.deepEqual(limitationsOf(s, gitlabCI), []);
});

test("Findings that the tool proves keep saying the pipeline cannot be created, and no schema message says what GitLab does", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${documented["a type"] ?? ""}---
stages: [build]
build:
  stage: deploy
  needs: [biuld]
  script: make
  retry: lots
`,
  });

  const messages = new Map(
    findingsOf(s, gitlabCI).map((f) => [f.rule_id, f.message]),
  );
  assert.ok(
    messages.get("gitlab-ci.unknown-job")?.includes("so GitLab rejects"),
  );
  assert.ok(
    messages.get("gitlab-ci.unknown-stage")?.includes("so GitLab rejects"),
  );
  assert.equal(messages.get("gitlab-ci.schema"), newSentence);
});

test("an input inside a list or a mapping is not checked either, and its neighbours are", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${documented["a type"] ?? ""}---
build:
  script: make
  needs:
    - job: other
      optional: $[[ inputs.optional ]]
  retry:
    max: $[[ inputs.count ]]
other:
  script: make
  retry: lots
`,
  });

  const found = findingsOf(s, gitlabCI);
  assert.deepEqual(
    found.map((f) => [f.rule_id, f.locations[0]?.start?.line]),
    [["gitlab-ci.schema", 15]],
  );
  assert.equal(limitationsOf(s, gitlabCI).length, 1);
});

test("a malformed header and a schema violation in a Test data file are notes", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml":
      "include:\n  - local: test/fixtures/ci.yml\nbuild:\n  script: make\n",
    "test/fixtures/ci.yml": `spec:
  inputs: [stage]
---
fixture:
  script: make
  retry: lots
`,
  });

  const found = findingsOf(s, gitlabCI);
  assert.equal(found.length, 2, JSON.stringify(found));
  for (const f of found) {
    assert.equal(f.rule_id, "gitlab-ci.schema");
    assert.equal(f.severity, "note");
    assert.ok(f.message.includes("Test data may be invalid"), f.message);
  }
});
