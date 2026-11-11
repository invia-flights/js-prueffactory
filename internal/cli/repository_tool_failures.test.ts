import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { Match } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: the tool of each repository Check exits
// with a code above 1 and writes to stderr. That is a failure of the tool,
// never a Finding about the project: the Check ends as tool_error with the
// reason code tool_failed, its reason quotes the end of the tool's text, and
// the Report holds no Finding and no Gate of it.

const stderrText = "tool crashed: out of luck near the end of the text\n";

function checkOf(
  r: StandInRun,
  id: string,
): StandInRun["report"]["checks"][number] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

function run(
  t: TestContext,
  project: string,
  check: string,
  match: Match,
  exit: number,
  stderr: string,
): Promise<StandInRun> {
  const original = copyProject(t, project);
  return standInRun(t, ["test", original, "--only", check], {
    containers: [{ match, exit, stderr }],
  });
}

// assertToolFailed: the Run is complete, the Check is the tool's failure.
// `recorded` is the tool's name in the Check's tool entry, `named` its name
// at the start of the reason.
function assertToolFailed(
  r: StandInRun,
  check: string,
  recorded: string,
  named: string,
  exit: number,
  quoted: string,
): void {
  assert.equal(r.code, 2, r.stderr);
  const c = checkOf(r, check);
  assert.equal(c.status, "tool_error", check);
  assert.equal(c.reason_code, "tool_failed", check);
  assert.equal(c.gate, 0, check);
  assert.equal(c.tool?.name, recorded, check);
  const reason = reasonOf(r, check);
  assert.ok(
    reason.startsWith(`${named} exited with ${String(exit)}: `),
    `reason of ${check}: ${reason}`,
  );
  assert.ok(reason.includes(quoted), `reason of ${check}: ${reason}`);
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === check),
    [],
    `a Finding of ${check}`,
  );
  assert.ok(
    r.report.findings.every((f) => !f.gate),
    "a Finding is a Gate",
  );
}

const cases: {
  check: string;
  project: string;
  recorded: string;
  named: string;
  match: Match;
}[] = [
  {
    check: "repository.dockerfile",
    project: "repository-files",
    recorded: "hadolint",
    named: "hadolint",
    match: { name: "hadolint-1" },
  },
  {
    check: "repository.shell",
    project: "repository-files",
    recorded: "shellcheck",
    named: "shellcheck",
    match: { image: "shellcheck" },
  },
  {
    check: "repository.compose",
    project: "ci-files",
    recorded: "docker-cli",
    named: "docker compose",
    match: { name: "compose-1" },
  },
  {
    check: "repository.github-actions",
    project: "ci-files",
    recorded: "actionlint",
    named: "actionlint",
    match: { name: "actionlint-1" },
  },
  {
    check: "repository.github-actions",
    project: "ci-files",
    recorded: "zizmor",
    named: "zizmor",
    match: { name: "zizmor-1" },
  },
  // Helm renders the charts before it lints them; either step can fail.
  {
    check: "repository.helm",
    project: "repository-files",
    recorded: "helm",
    named: "helm",
    match: { name: "helm-render-1" },
  },
  {
    check: "repository.helm",
    project: "repository-files",
    recorded: "helm",
    named: "helm",
    match: { name: "helm-1" },
  },
];

for (const c of cases) {
  const step = c.match.name ?? c.match.image ?? "";
  test(`${c.named} of ${c.check} that exits with 2 is a tool failure and no Finding (${step})`, async (t) => {
    const r = await run(t, c.project, c.check, c.match, 2, stderrText);

    assertToolFailed(
      r,
      c.check,
      c.recorded,
      c.named,
      2,
      "out of luck near the end",
    );
  });
}

test("a tool failure quotes only the end of a long text on stderr", async (t) => {
  const longText = "x".repeat(900) + "\nthe end: configuration unreadable\n";

  const r = await run(
    t,
    "repository-files",
    "repository.dockerfile",
    { name: "hadolint-1" },
    125,
    longText,
  );

  assertToolFailed(
    r,
    "repository.dockerfile",
    "hadolint",
    "hadolint",
    125,
    "the end: configuration unreadable",
  );
  const reason = reasonOf(r, "repository.dockerfile");
  assert.ok(reason.length < 600, `the whole text is quoted: ${reason}`);
});

test("Helm that fails while repository.kubernetes renders the charts is a tool failure of that Check", async (t) => {
  // The Check stops at the first failed render: kubeconform does not run, so
  // the plain manifests of the project are not checked either.
  const r = await run(
    t,
    "ci-files",
    "repository.kubernetes",
    { name: "helm-render-1" },
    2,
    stderrText,
  );

  const c = checkOf(r, "repository.kubernetes");
  assert.equal(c.status, "tool_error");
  assert.equal(c.reason_code, "tool_failed");
  assert.equal(c.gate, 0);
  assert.match(
    reasonOf(r, "repository.kubernetes"),
    /^helm exited with 2: tool crashed: out of luck/,
  );
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "repository.kubernetes"),
    [],
  );
  assert.deepEqual(
    r.docker.created().containers.filter((n) => n.includes("kubeconform")),
    [],
    "kubeconform ran after Helm failed",
  );
});
