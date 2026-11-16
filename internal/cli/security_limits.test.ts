import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: the limits of security.patterns. A Check
// that keeps fewer Findings than it found, or that did not scan a file, is
// partial and says so with a Limitation of the Report.

const packageJSON = '{"name":"patterns","version":"1.0.0","private":true}\n';

function project(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": packageJSON, ...files });
  return dir;
}

function checkOf(
  r: StandInRun,
  id: string,
): StandInRun["report"]["checks"][number] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

// njsscanHits is what njsscan prints for n hits of one rule in src/app.js,
// each on a line of its own.
function njsscanHits(n: number): string {
  const files: unknown[] = [];
  for (let i = 1; i <= n; i++) {
    files.push({
      file_path: "/code/src/app.js",
      match_lines: [i, i],
      match_position: [1, 10],
      match_string: `eval(x${String(i)})`,
    });
  }
  return JSON.stringify({
    errors: [],
    njsscan_version: "0.4.3",
    nodejs: {
      eval_nodejs: {
        files,
        metadata: {
          cwe: "CWE-95: Eval Injection",
          description: "eval of user data",
          severity: "ERROR",
        },
      },
    },
    templates: {},
  });
}

const app = "module.exports = function () {};\n";

test("more hits than the cap give a partial security.patterns that keeps the first ones and carries the Limitation findings_cut", async (t) => {
  // The Check keeps 2000 hits of one package.
  const r = await standInRun(
    t,
    ["test", project(t, { "src/app.js": app }), "--only", "security.patterns"],
    {
      containers: [
        {
          match: { image: "njsscan", cmd: "--json /code" },
          stdout: njsscanHits(2003),
        },
        {
          match: { image: "njsscan", cmd: "scan --config" },
          stdout: '{"results":[],"errors":[]}',
        },
      ],
    },
  );

  const c = checkOf(r, "security.patterns");
  assert.equal(c.status, "partial", r.stderr);
  assert.equal(c.reason_code, "check_could_not_run_on_some_files");
  assert.equal(
    r.report.findings.filter((f) => f.check_id === "security.patterns").length,
    2000,
  );
  const cut = r.report.limitations.filter(
    (l) => l.reason_code === "findings_cut",
  );
  assert.equal(cut.length, 1, JSON.stringify(r.report.limitations));
  assert.match(
    reasonOf(r, "security.patterns"),
    /some hits are missing from this Check/,
  );
});

test("5,000 hits of the tool-owned rules in one file keep the first 2,000 and say that 3,000 were cut", async (t) => {
  let source = "";
  const results: unknown[] = [];
  for (let i = 1; i <= 5000; i++) {
    source += `run(x${String(i)});\n`;
    results.push({
      check_id: "jspf.eval-non-literal",
      path: "/code/src/app.js",
      start: { line: i, col: 1 },
      end: { line: i, col: 10 },
      extra: {
        message: "Code is evaluated from a value that is not a literal.",
      },
    });
  }
  const r = await standInRun(
    t,
    [
      "test",
      project(t, { "src/app.js": source }),
      "--only",
      "security.patterns",
    ],
    {
      containers: [
        {
          match: { image: "njsscan", cmd: "scan --config" },
          stdout: JSON.stringify({ results, errors: [] }),
        },
      ],
    },
  );

  const c = checkOf(r, "security.patterns");
  assert.equal(c.status, "partial", r.stderr);
  const found = r.report.findings.filter(
    (f) => f.check_id === "security.patterns",
  );
  assert.equal(found.length, 2000);
  assert.equal(found[0]?.locations[0]?.start?.line, 1);
  assert.equal(found[1999]?.locations[0]?.start?.line, 2000);
  const cut = r.report.limitations.filter(
    (l) => l.reason_code === "findings_cut",
  );
  assert.equal(cut.length, 1, JSON.stringify(r.report.limitations));
  assert.match(cut[0]?.message ?? "", /3000 more were found/);
});

test("a file above the size limit is not scanned: security.patterns is partial with the Limitation files_too_large", async (t) => {
  // The limit is 1,000,000 bytes.
  const big = "// " + "x".repeat(1_000_000) + "\n";
  const r = await standInRun(
    t,
    [
      "test",
      project(t, { "src/app.js": app, "src/big.js": big }),
      "--only",
      "security.patterns",
    ],
    {},
  );

  const c = checkOf(r, "security.patterns");
  assert.equal(c.status, "partial", r.stderr);
  assert.equal(c.reason_code, "check_could_not_run_on_some_files");
  assert.match(
    reasonOf(r, "security.patterns"),
    /some files were not scanned; see the Limitation files_too_large/,
  );
  const large = r.report.limitations.filter(
    (l) => l.reason_code === "files_too_large",
  );
  assert.equal(large.length, 1, JSON.stringify(r.report.limitations));
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "security.patterns"),
    [],
  );
});

test("an njsscan-ignore comment is a Limitation: the njsscan Finding at that line may be missing", async (t) => {
  const r = await standInRun(
    t,
    [
      "test",
      project(t, {
        "src/app.js": "eval(input); // njsscan-ignore: eval_nodejs\n",
      }),
      "--only",
      "security.patterns",
    ],
    {},
  );

  const c = checkOf(r, "security.patterns");
  assert.equal(c.status, "completed", r.stderr);
  const l = r.report.limitations.filter(
    (x) => x.reason_code === "njsscan_ignore_comments",
  );
  assert.equal(l.length, 1, JSON.stringify(r.report.limitations));
});
