// repository.gitlab-ci end to end (Go: gitlab_ci_docker_test.go). The Check
// is native, but the Run around it still goes through the whole command. This
// file keeps one case; the others (a needs typo without a remote include, a
// missing local include, the Benchmark part) are fast tests in
// native_checks.test.ts, which run the same Run against the stand-in docker.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertNothingLeft,
  copyProject,
  realRun,
  treeFingerprint,
} from "./realrun.testutil.ts";
import {
  executionOf,
  findingsOf,
  fullReport,
  type FullReport,
  limitationsOf,
} from "./repository.testutil.ts";

const id = "repository.gitlab-ci";

function ruleFindings(s: FullReport, rule: string): FullReport["findings"] {
  return findingsOf(s, id).filter((f) => f.rule_id === rule);
}

test("broken GitLab CI files are errors without a Gate and an unresolved include is a Limitation", async (t) => {
  const original = copyProject(t, "ci-files");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", id]);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  const e = executionOf(s, id);
  assert.deepEqual(
    [e.status, e.outcome, e.context_id, e.gate],
    ["completed", "observations_only", "C-0001", 0],
  );
  // The schema error is an error without a Gate. The local include and the
  // !reference are fine.
  const schema = ruleFindings(s, "gitlab-ci.schema");
  assert.equal(schema.length, 1);
  assert.ok(schema[0]);
  assert.deepEqual([schema[0].gate, schema[0].severity], [false, "error"]);
  assert.equal(schema[0].locations[0]?.path, ".gitlab-ci.yml");
  assert.equal(schema[0].locations[0].start?.line, 23);
  // The remote include may define the job that needs names, so the typo is a note.
  const typo = ruleFindings(s, "gitlab-ci.unknown-job");
  assert.equal(typo.length, 1);
  assert.equal(typo[0]?.gate, false);
  assert.equal(typo[0].severity, "note");
  assert.ok(typo[0].message.includes("biuld"));
  // Spec 19, finding P16: a hidden job in needs and a ring of extends are
  // errors without a Gate whatever the remote include holds; a !reference to a
  // job no file read defines may point into the remote include: no Finding.
  const needs = ruleFindings(s, "gitlab-ci.invalid-needs");
  assert.equal(needs.length, 1);
  assert.deepEqual(
    [needs[0]?.gate, needs[0]?.severity, needs[0]?.locations[0]?.start?.line],
    [false, "error", 29],
  );
  const ring = ruleFindings(s, "gitlab-ci.circular-extends");
  assert.equal(ring.length, 1);
  assert.deepEqual(
    [ring[0]?.gate, ring[0]?.severity, ring[0]?.locations[0]?.start?.line],
    [false, "error", 34],
  );
  assert.deepEqual(ruleFindings(s, "gitlab-ci.unknown-reference"), []);
  const limitations = limitationsOf(s, id);
  assert.equal(limitations.length, 1);
  assert.equal(limitations[0]?.reason_code, "include_not_resolved");
  assert.ok(
    limitations[0].message.includes(
      "https://ci.example.com/templates/shared.yml",
    ),
  );
  assert.equal(s.summary.gates, 0);
  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});

test("a main file and an include with a spec header have their jobs checked, and a third document is a Limitation", async (t) => {
  const original = copyProject(t, "gitlab-ci-header");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", id]);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  assert.equal(executionOf(s, id).status, "completed");
  // .base is defined in the include after its header; the typo is in the
  // configuration after the main file's header, at its line of the file.
  const found = findingsOf(s, id);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.rule_id, "gitlab-ci.unknown-job");
  assert.equal(found[0].locations[0]?.start?.line, 22);
  const limitations = limitationsOf(s, id);
  assert.equal(limitations.length, 1);
  assert.equal(limitations[0]?.reason_code, "gitlab_ci_documents_ignored");
  assert.equal(limitations[0].path, "ci/base.yml");
  assert.equal(s.summary.gates, 0);
  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});
