import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { main } from "./cli.ts";
import { tempDir } from "./cli.testutil.ts";
import { copyProject, LineHook } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

// Spec 20 (score-cannot-be-moved), findings M8 and C13: a Run that examined
// nothing does not read like a pass. Seam A with the stand-in docker.

const nothingExaminedText =
  "No selected Check applies to this project, so the Run examined nothing.";
const noPackageText =
  "The project has no package.json, so the Run examined no package.";

interface Raw {
  run: { status: string; exit_code: number };
  limitations: {
    reason_code: string;
    message: string;
    check_id: string | null;
    path: string | null;
  }[];
  benchmark: { status: string; score: number | null; verdict: string };
  findings: { check_id: string }[];
  inventory: {
    size: unknown[];
    suppressions: { kind: string; count: number }[];
  };
  checks: { check_id: string; status: string; applicability: string }[];
  contexts: { kind: string; path: string }[];
}

function raw(r: StandInRun): Raw {
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Raw;
}

function reportMd(r: StandInRun): string {
  return readFileSync(join(r.reportDir, "report.md"), "utf8");
}

// folder makes a project folder that holds only the given files.
function folder(
  t: TestContext,
  name: string,
  files: Record<string, string>,
): string {
  const dir = join(tempDir(t), name);
  mkdirSync(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test("--only repository.helm on a project without a chart ends incomplete with exit code 2 and says that nothing was examined", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, [
    "test",
    "--only",
    "repository.helm",
    original,
  ]);

  assert.equal(r.code, 2, r.stderr);
  assert.deepEqual(check(r.reportDir), []);
  const doc = raw(r);
  assert.equal(doc.run.status, "incomplete");
  assert.equal(doc.run.exit_code, 2);
  assert.deepEqual(
    doc.limitations.filter((l) => l.reason_code === "nothing_examined"),
    [
      {
        reason_code: "nothing_examined",
        message: nothingExaminedText,
        check_id: null,
        path: null,
      },
    ],
  );
  assert.equal(
    doc.limitations.some((l) => l.reason_code === "no_package_found"),
    false,
  );
  // The result line of stderr and of report.md say it, not "0 of 0" alone.
  assert.ok(
    r.stderr.split("\n").some((l) => l.includes(nothingExaminedText)),
    r.stderr,
  );
  const result = reportMd(r)
    .split("\n")
    .find((l) => l.startsWith("**Result:**"));
  assert.ok(result?.includes("exit code 2") ?? false, result);
  assert.ok(result !== undefined);
  assert.ok(result.includes(nothingExaminedText), result);
  assert.ok(!result.includes("every selected applicable Check completed"));
});

test("a Run in which a selected Check applies and completes is not an empty Run", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, [
    "test",
    "--only",
    "security.secrets",
    original,
  ]);

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(raw(r).limitations, []);
  assert.equal(raw(r).run.status, "completed");
  assert.ok(!r.stderr.includes(nothingExaminedText));
});

test("--only with a name that selects no Check is still a usage error with exit code 3", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const err = new LineHook();

  const code = await main(
    ["test", "--only", "repository.helmm", original],
    (name) => noDocker(t)[name] ?? "",
    new LineHook(),
    err,
    new AbortController().signal,
  );

  assert.equal(code, 3);
  assert.ok(err.text.includes("repository.helmm"), err.text);
});

test("benchmark on a folder without package.json ends incomplete with exit code 2, no score and the results of the three Checks that ran", async (t) => {
  const original = folder(t, "notes", {
    "notes.txt": "nothing to see here\n",
    "config.env": "API_TOKEN=abc123 # gitleaks:allow\n",
  });

  const r = await standInRun(t, ["benchmark", original]);

  assert.equal(r.code, 2, r.stderr);
  assert.deepEqual(check(r.reportDir), []);
  const doc = raw(r);
  assert.equal(doc.run.status, "incomplete");
  assert.equal(doc.run.exit_code, 2);
  assert.deepEqual(
    doc.limitations.filter((l) => l.reason_code === "no_package_found"),
    [
      {
        reason_code: "no_package_found",
        message: noPackageText,
        check_id: null,
        path: null,
      },
    ],
  );
  assert.equal(
    doc.limitations.some((l) => l.reason_code === "nothing_examined"),
    false,
  );
  assert.equal(doc.benchmark.score, null);
  assert.equal(doc.benchmark.verdict, "incomplete");
  assert.equal(doc.benchmark.status, "incomplete");
  // The three Checks that apply to a folder still ran and completed, and
  // what they found stays in the Report.
  const ran = doc.checks
    .filter((c) => c.applicability === "applicable")
    .map((c) => [c.check_id, c.status]);
  assert.deepEqual(ran, [
    ["quality.size", "completed"],
    ["quality.suppressions", "completed"],
    ["security.secrets", "completed"],
  ]);
  assert.ok(doc.inventory.size.length > 0, "the size of the files is listed");
  assert.deepEqual(
    doc.inventory.suppressions.map((s) => [s.kind, s.count]),
    [["gitleaks:allow", 1]],
  );
  assert.ok(
    r.stderr.split("\n").some((l) => l.includes(noPackageText)),
    r.stderr,
  );
  const result = reportMd(r)
    .split("\n")
    .find((l) => l.startsWith("**Result:**"));
  assert.ok(result?.includes("exit code 2") ?? false, result);
  assert.ok(result !== undefined);
  assert.ok(result.includes(noPackageText), result);
  // The Benchmark section says why there is no score; areas do exist here.
  const md = reportMd(r);
  assert.ok(
    md.includes(
      "There is no single score: the project has no package.json, so no package was scored (`no_package_found`).",
    ),
    md,
  );
  assert.ok(!md.includes("no area has a part"), md);
});

test("the Findings of the Checks that ran in a folder without package.json are in the Report", async (t) => {
  const original = folder(t, "notes", {
    "secrets.txt":
      "token = sk_prod_51Hq9ZtLmNvXw3RbKd8YcFgPa7JeUo2VnSi4TxCzMh6Q\n",
  });

  const r = await standInRun(t, ["benchmark", original], {
    containers: [
      {
        match: { image: "gitleaks", cmd: "dir /snapshot" },
        exit: 2,
        stdout: JSON.stringify([
          {
            RuleID: "generic-api-key",
            Description: "A token.",
            StartLine: 1,
            EndLine: 1,
            StartColumn: 9,
            EndColumn: 59,
            Match: "REDACTED",
            Secret: "REDACTED",
            File: "/snapshot/secrets.txt",
          },
        ]),
      },
    ],
  });

  assert.equal(r.code, 2, r.stderr);
  const doc = raw(r);
  assert.equal(doc.run.status, "incomplete");
  assert.ok(doc.findings.some((f) => f.check_id === "security.secrets"));
  assert.ok(doc.limitations.some((l) => l.reason_code === "no_package_found"));
  assert.equal(doc.benchmark.score, null);
  assert.equal(doc.benchmark.verdict, "incomplete");
});

test("a project whose only package.json is in a sub-folder has a package and no Limitation for it", async (t) => {
  const original = folder(t, "tools-only", {
    "notes.txt": "hello\n",
    "tools/package.json": '{"name":"tools","version":"1.0.0"}\n',
    "tools/index.js": "module.exports = 1;\n",
  });

  const r = await standInRun(t, ["benchmark", original]);

  const doc = raw(r);
  assert.deepEqual(
    doc.contexts.filter((c) => c.kind === "package").map((c) => c.path),
    ["tools"],
  );
  assert.equal(
    doc.limitations.some((l) => l.reason_code === "no_package_found"),
    false,
  );
  assert.equal(
    doc.limitations.some((l) => l.reason_code === "nothing_examined"),
    false,
  );
});
