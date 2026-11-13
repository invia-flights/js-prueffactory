// Seam A without a Docker daemon: lint.existing reads ESLint's result from a
// file in a folder that the tool owns, so that a line the project's ESLint
// configuration prints to stdout does not hide the lint results (spec 18,
// finding L2). The stand-in docker answers the containers: the ESLint run
// prints "loading config" on stdout, and the copy of the result file out of the
// tool's folder gives what ESLint wrote there. The test project
// eslint-config-prints has the real configuration that prints; the real ESLint
// runs on it in lint_existing_result_file.docker.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import { findingsOf, type Full, oneExecution } from "./suites.testutil.ts";

const lintExisting = "lint.existing";

// The JSON that `eslint --format json` writes for the one error of the
// project: an unused variable in src/index.js.
const eslintResult = JSON.stringify([
  {
    filePath: "/work/src/index.js",
    messages: [
      {
        ruleId: "no-unused-vars",
        severity: 2,
        message: "'unused' is assigned a value but never used.",
        line: 1,
        column: 7,
        nodeType: "Identifier",
        endLine: 1,
        endColumn: 13,
      },
    ],
    suppressedMessages: [],
    errorCount: 1,
    fatalErrorCount: 0,
    warningCount: 0,
    fixableErrorCount: 0,
    fixableWarningCount: 0,
    usedDeprecatedRules: [],
  },
]);

const resultFile = "/jspf-lint/eslint.json";

function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

/** artifactText is the text of an artifact of the execution, by the end of its path. */
function artifactText(r: StandInRun, s: Full, name: string): string | null {
  const a = s.artifacts.find(
    (x) => x.check_id === lintExisting && x.path.endsWith(name),
  );
  return a === undefined
    ? null
    : readFileSync(join(r.reportDir, a.path), "utf8");
}

/** eslintContainers answer the version query, the ESLint run and the copy of the result file. */
function eslintContainers(
  run: ContainerAnswer,
  files: Record<string, string>,
): ContainerAnswer[] {
  return [
    {
      match: { cmd: "node_modules/eslint/package.json" },
      stdout: "9.39.5\n",
    },
    { match: { cmd: "eslint.js --format json" }, ...run },
    // The copy of the result file out of the tool's folder.
    { match: { mount: "/jspf-lint:ro" }, files },
  ];
}

test("a line that the ESLint configuration prints on stdout does not hide the results: the error is a Gate, the Run exits 1 and the line is in the command log", async (t) => {
  const original = copyProject(t, "eslint-config-prints");

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers(
      { stdout: "loading config\n" },
      { [resultFile]: eslintResult },
    ),
  });

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "completed", e.reason ?? "");
  assert.equal(e.gate, 1);
  assert.equal(e.tool?.name, "eslint");
  // ESLint exits 0 here: the stand-in does not model its exit code for errors.
  const fs = findingsOf(s, lintExisting);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.rule_id, "no-unused-vars");
  assert.equal(fs[0].gate, true);
  assert.equal(fs[0].locations[0]?.path, "src/index.js");
  assert.equal(r.code, 1, r.stderr);

  const log = artifactText(r, s, "eslint.log");
  assert.ok(log?.includes("loading config"), String(log));
  r.docker.assertNothingLeft();
});

test("the lint record in the Report shows the ESLint command with the output option and the option against unmatched patterns", async (t) => {
  const original = copyProject(t, "eslint-config-prints");

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers(
      { stdout: "loading config\n" },
      { [resultFile]: eslintResult },
    ),
  });

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  const command = [
    "node",
    "node_modules/eslint/bin/eslint.js",
    "--format",
    "json",
    "--output-file",
    resultFile,
    "--no-error-on-unmatched-pattern",
    ".",
  ];
  assert.deepEqual(e.command, command);
  const linters = JSON.parse(artifactText(r, s, "linters.json") ?? "null") as {
    linters: { name: string; command: string[] }[];
  };
  assert.deepEqual(
    linters.linters.map((l) => [l.name, l.command]),
    [["eslint", command]],
  );
});

test("the folder of the result file is one the project cannot write through the Working copy", async (t) => {
  const original = copyProject(t, "eslint-config-prints");

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers({}, { [resultFile]: eslintResult }),
  });

  const run = r.docker
    .lines()
    .find((l) => l.startsWith("create ") && l.includes("-lint-eslint-"));
  assert.ok(run, r.docker.lines().join("\n"));
  const volumes = [...run.matchAll(/--volume (\S+)/g)].map((m) => m[1] ?? "");
  const work = volumes.filter((v) => v.includes(":/work"));
  assert.equal(work.length, 1, run);
  assert.ok(work[0]?.endsWith(":/work:ro"), run);
  // The folder is a volume of its own, not a place below the Working copy.
  const out = volumes.filter((v) => v.includes(":/jspf-lint"));
  assert.equal(out.length, 1, run);
  assert.ok(!out[0]?.endsWith(":ro"), run);
  assert.ok(!resultFile.startsWith("/work/"));
});

for (const [what, files, summary] of [
  ["missing", {}, /left no result file/],
  ["empty", { [resultFile]: "" }, /JSON/],
  ["no JSON", { [resultFile]: "loading config\n[]" }, /JSON/],
] as const) {
  test(`a result file that is ${what} is tool_output_unreadable with the raw output kept, and no Finding`, async (t) => {
    const original = copyProject(t, "eslint-config-prints");

    const r = await standInRun(t, ["test", original, "--only", lintExisting], {
      containers: eslintContainers(
        { stdout: "loading config\n", stderr: "a warning\n" },
        files,
      ),
    });

    const s = report(r);
    const e = oneExecution(s, lintExisting);
    assert.equal(e.status, "tool_error", e.reason ?? "");
    assert.equal(e.reason_code, "tool_output_unreadable");
    assert.match(e.reason ?? "", summary);
    assert.equal(e.gate, 0);
    assert.deepEqual(findingsOf(s, lintExisting), []);
    assert.equal(
      artifactText(r, s, "lint-eslint.stdout.txt"),
      "loading config\n",
    );
    assert.equal(artifactText(r, s, "lint-eslint.stderr.txt"), "a warning\n");
    assert.equal(r.code, 2, r.stderr);
  });
}
