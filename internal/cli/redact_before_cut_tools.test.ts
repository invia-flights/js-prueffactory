// Seam A with the stand-in docker: a secret at the edge of a cut is gone from
// the reason of a failing tool (spec 21, ticket 08; findings S5 and E3). The
// project's .env names a value, and the stand-in prints that value across the
// point where a Check keeps the end of the tool's stderr. Whatever the Check
// keeps of the text, no half of the value is in any file of the report folder.
// Ticket 07 moved the Suite, install and runtime Checks; these are the lint,
// type, repository, API, security, quality and SBOM Checks.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Match } from "../testkit/docker.testutil.ts";
import {
  across,
  acrossFromStart,
  assertNoFragment,
  project,
  reportOf,
} from "./redact_before_cut.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

interface Case {
  /** check is the Check that is selected. */
  check: string;
  /** project is the test project the Run starts from. */
  project: string;
  /** match picks the container that fails. */
  match: Match;
  /** keeps is how many bytes of stderr the Check keeps. */
  keeps: number;
  /** reasonStart is what the reason begins with, to show it is the tool's failure. */
  reasonStart: RegExp;
  /** exit is the tool's exit code. */
  exit?: number;
  /** oomKilled makes the container one that the kernel killed for memory. */
  oomKilled?: boolean;
}

const cases: Case[] = [
  {
    check: "repository.dockerfile",
    project: "repository-files",
    match: { name: "hadolint-1" },
    keeps: 400,
    reasonStart: /^hadolint exited with 2: /,
  },
  {
    check: "repository.compose",
    project: "ci-files",
    match: { name: "compose-1" },
    keeps: 400,
    reasonStart: /^docker compose exited with 2: /,
  },
  {
    check: "repository.github-actions",
    project: "ci-files",
    match: { name: "zizmor-1" },
    keeps: 400,
    reasonStart: /^zizmor exited with 2: /,
  },
  {
    check: "repository.helm",
    project: "repository-files",
    match: { name: "helm-render-1" },
    keeps: 400,
    reasonStart: /^helm exited with 2: /,
  },
  {
    check: "repository.helm",
    project: "repository-files",
    match: { name: "helm-1" },
    keeps: 400,
    reasonStart: /^helm exited with 2: /,
  },
  {
    check: "repository.kubernetes",
    project: "ci-files",
    match: { name: "helm-render-1" },
    keeps: 400,
    reasonStart: /^helm exited with 2: /,
  },
  {
    check: "security.dependencies",
    project: "vulnerable-dependency",
    match: { name: "osv-c-0002" },
    keeps: 400,
    reasonStart: /^osv-scanner exited with 2: /,
  },
  {
    check: "security.patterns",
    project: "security-patterns",
    match: { name: "njsscan-c-0002" },
    keeps: 400,
    reasonStart: /exited with 2: /,
  },
  {
    check: "sbom.generate",
    project: "clean-mocha",
    match: { cmd: "npm sbom" },
    keeps: 400,
    reasonStart: /^`npm sbom` exited with 2: /,
  },
  {
    check: "deps.tree",
    project: "clean-mocha",
    match: { cmd: "npm ls --all --json" },
    keeps: 400,
    reasonStart: /: /,
  },
  {
    check: "quality.unused",
    project: "typed-js-handlers",
    match: { cmd: "knip/bin/knip.js" },
    keeps: 800,
    reasonStart: /^Knip exited with 2: /,
  },
  {
    check: "types.javascript",
    project: "typed-js-handlers",
    match: { cmd: "typescript7/bin/tsc" },
    keeps: 800,
    reasonStart: /: /,
  },
  {
    check: "types.strictness",
    project: "typed-js-handlers",
    match: { name: "strictness-basic-c-0002" },
    keeps: 400,
    exit: 137,
    oomKilled: true,
    reasonStart: /^strictness-basic ran out of memory: /,
  },
  {
    check: "lint.typed",
    project: "typed-js-handlers",
    match: { name: "typedlint-c-0002" },
    keeps: 800,
    reasonStart: /^ESLint exited with 2: /,
  },
];

for (const c of cases) {
  test(`${c.check} (${c.match.name ?? c.match.cmd ?? c.match.image ?? ""}): a secret across the cut of the tool's stderr is gone from the reason`, async (t) => {
    const original = project(t, c.project);

    const r = await standInRun(t, ["test", original, "--only", c.check], {
      containers: [
        {
          match: c.match,
          exit: c.exit ?? 2,
          oomKilled: c.oomKilled ?? false,
          stderr: across("tool crashed: ", c.keeps),
        },
      ],
    });

    const reason = reasonOf(r, c.check);
    assert.match(reason, c.reasonStart, r.stderr);
    assertNoFragment(r);
  });
}

const probeAnswer =
  '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n';

test("package.install: a secret across the cut of a failed script and of its output is gone from the Finding and its Evidence", async (t) => {
  const original = project(t, "failing-install-script");
  // The script's output comes before npm's closing block, as npm writes it.
  const lines = [
    across("script output: ", 2000),
    "npm error code ELIFECYCLE",
    "npm error command failed",
    `npm error command sh -c ${acrossFromStart("node build.js ", 200)}`,
    "npm error Lifecycle script `preinstall` failed",
  ];

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install"],
    {
      containers: [
        {
          match: { name: "scripts-c-0002" },
          exit: 1,
          stderr: lines.join("\n") + "\n",
        },
        { match: { cmd: "mocha-probe.js" }, stdout: probeAnswer },
      ],
    },
  );

  const findings = reportOf(r).findings;
  const f = findings.find((x) => x.rule_id === "lifecycle-script-failed");
  assert.ok(f, JSON.stringify(findings) + r.stderr);
  assert.match(f.message, /The script `node build\.js /);
  assertNoFragment(r);
});

test("repository.dockerfile: a secret across the cut of a long message is gone from the title of the Finding", async (t) => {
  const original = project(t, "repository-files");
  const stdout = JSON.stringify([
    {
      code: "DL3000",
      column: 1,
      file: "/snapshot/Dockerfile",
      level: "error",
      line: 1,
      message: acrossFromStart("", 118),
    },
  ]);

  const r = await standInRun(
    t,
    ["test", original, "--only", "repository.dockerfile"],
    { containers: [{ match: { name: "hadolint-1" }, exit: 1, stdout }] },
  );

  const findings = reportOf(r).findings;
  const f = findings.find((x) => x.check_id === "repository.dockerfile");
  assert.ok(f, JSON.stringify(findings) + r.stderr);
  assertNoFragment(r);
});
