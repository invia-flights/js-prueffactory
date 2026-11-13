// Seam A without a Docker daemon: artifacts.structured and repository.gitlab-ci
// on the testdata projects broken-structured-files, ci-files and
// repository-files (spec 23, P18; ticket 18). Both Checks are native: they
// read the Snapshot on the host and start no container, so the stand-in
// docker answers only the Run around them. These tests moved here from the
// Docker tests (structured.docker.test.ts, gitlab_ci.docker.test.ts), which
// keep one case per Check.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  byPath,
  executionIn,
  findingsIn,
  parseReport,
} from "./parse.testutil.ts";
import { copyProject, treeFingerprint } from "./realrun.testutil.ts";
import {
  executionOf,
  findingsOf,
  fullReport,
  type FullReport,
  limitationsOf,
} from "./repository.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const gitlabCI = "repository.gitlab-ci";
const structured = "artifacts.structured";

/** nothingLeft checks that the Run left no Docker resource and no Snapshot copy. */
function nothingLeft(r: StandInRun): void {
  r.docker.assertNothingLeft();
  assert.deepEqual(readdirSync(r.tmp), [], "the Snapshot copy is left");
}

/** nativeRun runs one native Check on a copy of a testdata project. */
async function nativeRun(
  t: TestContext,
  original: string,
  check: string,
  command = "test",
): Promise<StandInRun> {
  return standInRun(t, [command, original, "--only", check]);
}

function ruleFindings(s: FullReport, rule: string): FullReport["findings"] {
  return findingsOf(s, gitlabCI).filter((f) => f.rule_id === rule);
}

// --- artifacts.structured ---

test("broken structured files are Gates except in Test data", async (t) => {
  const original = copyProject(t, "broken-structured-files");
  const before = treeFingerprint(original);

  const r = await nativeRun(t, original, `${structured},${gitlabCI}`);

  assert.equal(r.code, 1, r.stderr);
  const s = parseReport(r);
  const executions = s.checks.filter((e) => e.check_id === structured);
  assert.deepEqual(
    executions.map((e) => [e.context_id, e.status]),
    [["C-0001", "completed"]],
  );

  // The commented files of the table (tsconfig.json, tsconfig/base.json,
  // turbo.json, .mocharc.json, .vscode/sub/launch.json, config/runtime.jsonc)
  // and .gitlab-ci.yml (!reference) are accepted, so exactly these three
  // files have a Finding that is an error, and the commented config file of
  // an unknown tool has the warning (spec 18, P2).
  const found = byPath(findingsIn(s, structured));
  assert.deepEqual([...found.keys()].sort(), [
    ".toolrc.json",
    "config/settings.json",
    "deploy/values.yaml",
    "test/fixtures/invalid.json",
  ]);

  const json = found.get("config/settings.json");
  assert.deepEqual(
    [json?.gate, json?.severity, json?.in_test_data, json?.title],
    [true, "error", false, "JSON file does not parse"],
  );
  assert.deepEqual(json?.locations[0]?.start, { line: 4, column: 1 });

  const yaml = found.get("deploy/values.yaml");
  assert.deepEqual(
    [yaml?.gate, yaml?.title],
    [true, "YAML file does not parse"],
  );
  // The tab-indented line.
  assert.equal(yaml?.locations[0]?.start?.line, 3);

  const unknownTool = found.get(".toolrc.json");
  assert.deepEqual(
    [unknownTool?.rule_id, unknownTool?.gate, unknownTool?.severity],
    ["json-with-comments", false, "warning"],
  );

  const note = found.get("test/fixtures/invalid.json");
  assert.deepEqual(
    [note?.gate, note?.severity, note?.in_test_data],
    [false, "note", true],
  );
  assert.equal(s.summary.gates, 2);

  // The !reference tag of its .gitlab-ci.yml is no problem for the CI Check.
  assert.deepEqual(
    [executionIn(s, gitlabCI).status, executionIn(s, gitlabCI).outcome],
    ["completed", "passed"],
  );
  assert.deepEqual(findingsIn(s, gitlabCI), []);

  assert.equal(treeFingerprint(original), before, "the Original changed");
  nothingLeft(r);
});

test("artifacts.structured finds nothing in repository-files, and repository.gitlab-ci has no file to read there", async (t) => {
  const original = copyProject(t, "repository-files");

  const r = await nativeRun(t, original, `${structured},${gitlabCI}`);

  // repository-files has no package.json, so the Run examined no package: exit
  // code 2 and the Limitation no_package_found (spec 20, finding C13). The two
  // Checks still ran and found nothing.
  assert.equal(r.code, 2, r.stderr);
  const s = parseReport(r);
  assert.deepEqual(
    fullReport(r)
      .limitations.filter((l) => l.reason_code === "no_package_found")
      .map((l) => l.message),
    ["The project has no package.json, so the Run examined no package."],
  );
  assert.deepEqual(
    [executionIn(s, structured).status, executionIn(s, structured).outcome],
    ["completed", "passed"],
  );
  assert.deepEqual(findingsIn(s, structured), []);
  // The folder has many repository files and no .gitlab-ci.yml.
  assert.deepEqual(
    [executionIn(s, gitlabCI).applicability, executionIn(s, gitlabCI).status],
    ["not_applicable", "not_started"],
  );
  assert.deepEqual(findingsIn(s, gitlabCI), []);
  nothingLeft(r);
});

// --- repository.gitlab-ci ---

test("broken GitLab CI files are errors without a Gate and an unresolved include is a Limitation", async (t) => {
  const original = copyProject(t, "ci-files");
  const before = treeFingerprint(original);

  const r = await nativeRun(t, original, `${structured},${gitlabCI}`);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  const e = executionOf(s, gitlabCI);
  assert.deepEqual(
    [e.status, e.outcome, e.context_id, e.gate],
    ["completed", "observations_only", "C-0001", 0],
  );
  // Every file of ci-files parses; its errors are those of the CI Check.
  assert.deepEqual(
    [executionOf(s, structured).status, executionOf(s, structured).outcome],
    ["completed", "passed"],
  );
  assert.deepEqual(findingsOf(s, structured), []);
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
  const limitations = limitationsOf(s, gitlabCI);
  assert.equal(limitations.length, 1);
  assert.equal(limitations[0]?.reason_code, "include_not_resolved");
  assert.ok(
    limitations[0].message.includes(
      "https://ci.example.com/templates/shared.yml",
    ),
  );
  assert.equal(s.summary.gates, 0);
  assert.equal(treeFingerprint(original), before, "the Original changed");
  nothingLeft(r);
});

test("without an unresolved include a needs typo is an error without a Gate", async (t) => {
  const original = copyProject(t, "ci-files");
  const ci = join(original, ".gitlab-ci.yml");
  const data = readFileSync(ci, "utf8");
  const without = data.replace(
    "  - remote: https://ci.example.com/templates/shared.yml\n",
    "",
  );
  assert.notEqual(
    without,
    data,
    "the remote include is not in the testdata project",
  );
  writeFileSync(ci, without);

  const r = await nativeRun(t, original, gitlabCI);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  const typo = ruleFindings(s, "gitlab-ci.unknown-job");
  assert.equal(typo.length, 1);
  assert.ok(typo[0]);
  assert.deepEqual([typo[0].gate, typo[0].severity], [false, "error"]);
  assert.equal(typo[0].locations[0]?.start?.line, 21);
  assert.equal(s.summary.gates, 0);
  assert.deepEqual(limitationsOf(s, gitlabCI), []);
});

// Spec 19, ticket 26 (finding P16): the three rules of references that GitLab
// rejects, on ci-files. The remote include of the project is not resolved, so a
// !reference to a job the Check did not read gives no Finding until the
// include is gone.
test("needs on a hidden job and a ring of extends are errors without a Gate, and a !reference to a missing job is one only when no include is unresolved", async (t) => {
  const original = copyProject(t, "ci-files");

  const r = await nativeRun(t, original, gitlabCI);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  const needs = ruleFindings(s, "gitlab-ci.invalid-needs");
  assert.equal(needs.length, 1);
  assert.ok(needs[0]);
  assert.deepEqual(
    [needs[0].gate, needs[0].severity, needs[0].locations[0]?.start?.line],
    [false, "error", 29],
  );
  assert.ok(needs[0].message.includes(".setup"), needs[0].message);
  const ring = ruleFindings(s, "gitlab-ci.circular-extends");
  assert.equal(ring.length, 1);
  assert.deepEqual(
    [ring[0]?.gate, ring[0]?.severity, ring[0]?.locations[0]?.start?.line],
    [false, "error", 34],
  );
  assert.deepEqual(ruleFindings(s, "gitlab-ci.unknown-reference"), []);
  assert.equal(s.summary.gates, 0);

  const ci = join(original, ".gitlab-ci.yml");
  writeFileSync(
    ci,
    readFileSync(ci, "utf8").replace(
      "  - remote: https://ci.example.com/templates/shared.yml\n",
      "",
    ),
  );
  const again = fullReport(await nativeRun(t, original, gitlabCI));
  const missing = ruleFindings(again, "gitlab-ci.unknown-reference");
  assert.equal(missing.length, 1);
  assert.ok(missing[0]);
  assert.deepEqual(
    [
      missing[0].gate,
      missing[0].severity,
      missing[0].locations[0]?.start?.line,
    ],
    [false, "error", 43], // one line above: the remote include is gone
  );
  assert.ok(missing[0].message.includes(".missing-template"));
  assert.equal(again.summary.gates, 0);
});

test("a missing local include is an error and does not fail the Run", async (t) => {
  const original = copyProject(t, "ci-files");
  rmSync(join(original, "ci", "deployment.yml"));

  const r = await nativeRun(t, original, gitlabCI);

  assert.equal(r.code, 0, r.stderr);
  const missing = ruleFindings(fullReport(r), "gitlab-ci.include-missing");
  assert.equal(missing.length, 1);
  assert.ok(missing[0]);
  assert.deepEqual([missing[0].gate, missing[0].severity], [false, "error"]);
  assert.ok(missing[0].message.includes("ci/deployment.yml"));
});

test("a main file and an include with a spec header have their jobs checked, and a third document is a Limitation", async (t) => {
  const original = copyProject(t, "gitlab-ci-header");

  const r = await nativeRun(t, original, gitlabCI);

  assert.equal(r.code, 0, r.stderr);
  const s = fullReport(r);
  // The job `build` extends .base, which the include defines after its header,
  // so the only Finding is the typo in the configuration after the main
  // file's header, at its line of the file.
  const found = findingsOf(s, gitlabCI);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.rule_id, "gitlab-ci.unknown-job");
  assert.deepEqual([found[0].gate, found[0].severity], [false, "error"]);
  assert.equal(found[0].locations[0]?.path, ".gitlab-ci.yml");
  assert.equal(found[0].locations[0].start?.line, 22);
  const limitations = limitationsOf(s, gitlabCI);
  assert.equal(limitations.length, 1, JSON.stringify(limitations));
  assert.equal(limitations[0]?.reason_code, "gitlab_ci_documents_ignored");
  assert.equal(limitations[0].path, "ci/base.yml");
  assert.ok(limitations[0].message.includes("1 YAML document"));
  nothingLeft(r);
});

test("the Benchmark has a GitLab CI part and the schema hash in the fingerprint", async (t) => {
  const original = copyProject(t, "ci-files");

  const r = await nativeRun(t, original, gitlabCI, "benchmark");

  const s = fullReport(r);
  const part = s.benchmark?.areas
    .flatMap((a) => a.parts)
    .find((p) => p.id === "gitlab_ci");
  assert.equal(part?.state, "measured", JSON.stringify(part));
  // The schema errors of one file are one problem, and the hidden job in
  // needs and the ring of extends are one each (spec 19, finding P16).
  assert.equal(part.raw_value, 3);
  assert.equal(
    s.benchmark?.fingerprint.fields.gitlab_ci_schema_hash?.length,
    64,
  );
});
