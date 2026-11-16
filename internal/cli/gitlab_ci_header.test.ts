// Seam A with the stand-in docker: repository.gitlab-ci reads every YAML
// document of a CI file (spec 18, P4). A first document whose only top-level
// key is `spec` is the header and the second document is the pipeline
// configuration; any other further document is ignored with a Limitation.
// The header is not judged against the editor schema: see
// gitlab_ci_inputs.test.ts (ticket 17).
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
const documentsIgnored = "gitlab_ci_documents_ignored";
const packageJSON = '{"name":"ci","version":"1.0.0","private":true}\n';

// header is a spec header that GitLab's schema for editors accepts today.
const header = `spec:
  inputs:
    env:
      type: string
      default: dev
`;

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

function rules(s: FullReport): [string | null, string, number | undefined][] {
  return findingsOf(s, gitlabCI).map((f) => [
    f.rule_id,
    f.locations[0]?.path ?? "",
    f.locations[0]?.start?.line,
  ]);
}

test("the jobs after a spec header and --- are checked, at their line of the file", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${header}---
build:
  script: make
test:
  needs: [biuld]
  script: make test
`,
  });

  // The header is lines 1 to 5, the separator line 6, the job `test` line 9
  // and its needs entry line 10.
  assert.deepEqual(rules(s), [["gitlab-ci.unknown-job", ".gitlab-ci.yml", 10]]);
  assert.deepEqual(limitationsOf(s, gitlabCI), []);
});

test("a correct file with a header has no Finding and no Limitation", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${header}---
build:
  script: make
test:
  needs: [build]
  script: make test
`,
  });

  assert.deepEqual(findingsOf(s, gitlabCI), []);
  assert.deepEqual(limitationsOf(s, gitlabCI), []);
});

test("a main file may extend a job that a local include with a header defines", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `include:
  - local: ci/base.yml
build:
  extends: .base
  script: make
`,
    "ci/base.yml": `${header}---
.base:
  image: node:24
`,
  });

  assert.deepEqual(findingsOf(s, gitlabCI), []);
  assert.deepEqual(limitationsOf(s, gitlabCI), []);
});

test("a job of an include with a header is checked at its line of that file", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `include:
  - local: ci/base.yml
`,
    "ci/base.yml": `${header}---
.base:
  image: node:24
build:
  extends: .bsae
  script: make
`,
  });

  assert.deepEqual(rules(s), [["gitlab-ci.unknown-job", "ci/base.yml", 10]]);
});

test("a third document is ignored and the Limitation names the file and the count", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${header}---
build:
  script: make
---
other:
  needs: [nothing]
  script: make
`,
  });

  assert.deepEqual(findingsOf(s, gitlabCI), []);
  const l = limitationsOf(s, gitlabCI);
  assert.equal(l.length, 1, JSON.stringify(l));
  assert.equal(l[0]?.reason_code, documentsIgnored);
  assert.equal(l[0].path, ".gitlab-ci.yml");
  assert.ok(l[0].message.includes(".gitlab-ci.yml"), l[0].message);
  assert.ok(l[0].message.includes("1 YAML document"), l[0].message);
});

test("when the first document is no header and more follow, the first is the configuration and the rest is ignored", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `build:
  needs: [biuld]
  script: make
---
other:
  needs: [nothing]
  script: make
---
third:
  script: make
`,
  });

  // Only the first document is read: its typo is reported, the others' not.
  assert.deepEqual(rules(s), [["gitlab-ci.unknown-job", ".gitlab-ci.yml", 2]]);
  const l = limitationsOf(s, gitlabCI);
  assert.equal(l.length, 1, JSON.stringify(l));
  assert.equal(l[0]?.reason_code, documentsIgnored);
  assert.equal(l[0].path, ".gitlab-ci.yml");
  assert.ok(l[0].message.includes("2 YAML documents"), l[0].message);
});

test("a YAML error in a document that is not read does not make the file unreadable", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `${header}---
build:
  script: make
---
broken: [
`,
  });

  assert.deepEqual(rules(s), []);
  const l = limitationsOf(s, gitlabCI);
  assert.equal(l.length, 1, JSON.stringify(l));
  assert.equal(l[0]?.reason_code, documentsIgnored);
  assert.ok(l[0].message.includes("1 YAML document"), l[0].message);
});

test("an include that has a second document without a header gets the Limitation for its own file", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": `include:
  - local: ci/more.yml
`,
    "ci/more.yml": "build:\n  script: make\n---\nother:\n  script: make\n",
  });

  const l = limitationsOf(s, gitlabCI);
  assert.equal(l.length, 1, JSON.stringify(l));
  assert.equal(l[0]?.path, "ci/more.yml");
  assert.ok(l[0].message.includes("ci/more.yml"), l[0].message);
});

test("a header without a second document, and a first document with spec next to other keys, are one configuration", async (t) => {
  const onlyHeader = await report(t, { ".gitlab-ci.yml": header });
  assert.deepEqual(findingsOf(onlyHeader, gitlabCI), []);
  assert.deepEqual(limitationsOf(onlyHeader, gitlabCI), []);

  const next = await report(t, {
    ".gitlab-ci.yml": `spec:
  inputs:
    env:
      type: string
build:
  needs: [biuld]
  script: make
`,
  });
  assert.deepEqual(rules(next), [
    ["gitlab-ci.unknown-job", ".gitlab-ci.yml", 6],
  ]);
  assert.deepEqual(limitationsOf(next, gitlabCI), []);
});

test("a second document after a configuration is ignored and the schema judges the first (the Go oracle's yaml-bad-utf8-free)", async (t) => {
  const s = await report(t, {
    ".gitlab-ci.yml": "test: {script: make, retry: lots}\n---\nsecond: doc\n",
  });

  const found = findingsOf(s, gitlabCI);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.rule_id, "gitlab-ci.schema");
  assert.equal(found[0].locations[0]?.start?.line, 1);
  const l = limitationsOf(s, gitlabCI);
  assert.equal(l.length, 1, JSON.stringify(l));
  assert.equal(l[0]?.reason_code, documentsIgnored);
  assert.ok(l[0].message.includes("1 YAML document"), l[0].message);
});
