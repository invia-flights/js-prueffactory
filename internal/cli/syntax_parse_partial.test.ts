import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 15, ticket 14; L10): syntax.parse
// writes one line per file as it goes. A container that is still checking
// when the Check's time limit or the Budget ends has its lines kept: the Check
// is partial, the Findings of the files it checked are in the Report, and the
// Limitation files_not_checked says how many files were left.
//
// The stand-in container writes the lines of 120 of 300 files and hangs.
// A hanging container waits for the limit, so the table of limits
// (internal/limits/limits.ts) makes the limit a couple of seconds: the
// stand-in writes its lines when the container starts, long before that.

const testTimeout = 60_000;
const limitMs = 2_000;

const total = 300;
const checkedBeforeTheEnd = 120;
const left = total - checkedBeforeTheEnd;
const notChecked = `${String(left)} of ${String(total)} files were not checked before the time limit`;

const syntaxError = (path: string): string =>
  `${path}:1\nconst x = ;\n          ^\n\nSyntaxError: Unexpected token ';'`;

/** project has 300 files, the paths in `broken` among them do not parse. */
function project(t: TestContext, broken: string[]): string {
  const dir = tempDir(t);
  const files: Record<string, string> = {
    "package.json": '{"name":"many-files","version":"1.0.0","private":true}\n',
  };
  for (const path of okPaths(broken)) files[path] = "module.exports = 1;\n";
  for (const b of broken) files[b] = "const x = ;\n";
  writeFiles(dir, files);
  return dir;
}

const name = (i: number): string => `src/f${String(i).padStart(3, "0")}.js`;

/** okPaths are the files that parse: the 300 files are these and the broken ones. */
const okPaths = (broken: string[]): string[] =>
  Array.from({ length: total - broken.length }, (_, i) => name(i));

/**
 * linesOfTheFirst is what the helper wrote before the container hung: its
 * first line and the lines of the first `n` files in path order. The files in
 * `broken` fail, the others parse.
 */
function linesOfTheFirst(n: number, broken: string[]): string {
  const lines = [JSON.stringify({ node_version: "v24.11.0" })];
  const paths = okPaths(broken).concat(broken).sort().slice(0, n);
  for (const path of paths) {
    lines.push(
      JSON.stringify(
        broken.includes(path)
          ? {
              path,
              state: "failed",
              line: 1,
              column: 11,
              rule: "SyntaxError",
              message: "Unexpected token ';'",
              output: syntaxError(path),
            }
          : { path, state: "ok" },
      ),
    );
  }
  return lines.join("\n") + "\n";
}

function executionOf(r: StandInRun, checkID: string) {
  return r.report.checks.find((c) => c.check_id === checkID);
}

function assertPartialSyntax(r: StandInRun): void {
  const parse = executionOf(r, "syntax.parse");
  assert.equal(parse?.status, "partial");
  assert.equal(parse.reason_code, "files_not_checked");
  assert.equal(reasonOf(r, "syntax.parse"), notChecked);
  const limitations = r.report.limitations.filter(
    (l) => l.reason_code === "files_not_checked",
  );
  assert.equal(limitations.length, 1, JSON.stringify(r.report.limitations));
  assert.equal(limitations[0]?.check_id, "syntax.parse");
  assert.equal(limitations[0].message, notChecked);
  assert.deepEqual(check(r.reportDir), []);
}

test(
  "a container that hangs after the lines of 120 of 300 files ends syntax.parse partial at its time limit: the Findings of those files are in the Report, the Limitation says 180 files were not checked, and a Gate decides the exit code",
  { timeout: testTimeout },
  async (t) => {
    // Two files that fail, one of them among the 120 and one of them not.
    const early = "src/a-early.js";
    const late = "src/z-late.js";
    const original = project(t, [early, late]);

    const r = await standInRun(
      t,
      ["test", original, "--only", "syntax.parse"],
      {
        containers: [
          {
            match: { cmd: "/jspf/syntax-parse.js" },
            hang: true,
            stdout: linesOfTheFirst(checkedBeforeTheEnd, [early, late]),
          },
        ],
      },
      { limits: { checkMs: limitMs } },
    );

    assertPartialSyntax(r);
    const findings = r.report.findings.filter(
      (f) => f.check_id === "syntax.parse",
    );
    assert.deepEqual(
      findings.map((f) => [f.locations[0]?.path, f.gate]),
      [[early, true]],
    );
    assert.match(
      r.stderr,
      /finished syntax\.parse in .*: partial, files_not_checked, 1 finding/,
    );
    // A Gate fires: exit 1, as for every Check that has one.
    assert.equal(r.code, 1);
    assert.equal(r.report.run.exit_code, 1);
    // The hung container was removed by force.
    assert.ok(
      r.docker
        .lines()
        .some((l) => l.startsWith("rm --force") && l.includes("-syntax-")),
    );
    r.docker.assertNothingLeft();
  },
);

test(
  "without a Gate among the 120 files, a partial syntax.parse makes the Run incomplete: exit code 2",
  { timeout: testTimeout },
  async (t) => {
    const original = project(t, []);

    const r = await standInRun(
      t,
      ["test", original, "--only", "syntax.parse"],
      {
        containers: [
          {
            match: { cmd: "/jspf/syntax-parse.js" },
            hang: true,
            stdout: linesOfTheFirst(checkedBeforeTheEnd, []),
          },
        ],
      },
      { limits: { checkMs: limitMs } },
    );

    assertPartialSyntax(r);
    assert.deepEqual(
      r.report.findings.filter((f) => f.check_id === "syntax.parse"),
      [],
    );
    assert.equal(r.code, 2);
    assert.equal(r.report.run.status, "incomplete");
    const md = readFileSync(join(r.reportDir, "report.md"), "utf8");
    assert.match(md, /files_not_checked/);
    r.docker.assertNothingLeft();
  },
);

test(
  "when the Budget ends before the Check's own time limit, the lines written so far stay too",
  // Two Runs, and the second lasts its whole Budget of about six times the
  // time that a loaded machine needs to reach the container: a fixed
  // minute is not enough there. The timeout is no part of what the test pins.
  { timeout: 5 * testTimeout },
  async (t) => {
    const early = "src/a-early.js";
    const original = project(t, [early]);
    const scenario = {
      daemon: { cpus: 2 },
      containers: [
        {
          match: { cmd: "/jspf/syntax-parse.js" },
          hang: true,
          stdout: linesOfTheFirst(checkedBeforeTheEnd, [early]),
        },
      ],
    };

    // How long this machine takes to bring a Run to the container that hangs:
    // a first Run goes that far and is cancelled. The Budget of the Run under
    // test is a multiple of it, so that the Run reaches the container however
    // slow the machine is (the same method as the Budget test in limits.test.ts).
    const began = Date.now();
    let toHangMs = 0;
    const first = new AbortController();
    await standInRun(
      t,
      ["test", original, "--only", "syntax.parse"],
      scenario,
      {
        signal: first.signal,
        onStderrLine: (line) => {
          if (toHangMs === 0 && line.includes("running syntax.parse")) {
            toHangMs = Date.now() - began;
            first.abort();
          }
        },
      },
    );
    assert.ok(toHangMs > 0, "the first Run never reached syntax.parse");
    const reserveMs = Math.max(1_000, 2 * toHangMs);
    const budgetMs = reserveMs + Math.max(2_000, 3 * toHangMs);

    const r = await standInRun(
      t,
      [
        "test",
        original,
        "--only",
        "syntax.parse",
        "--budget",
        `${String(budgetMs)}ms`,
      ],
      scenario,
      // The Check's own time limit stays at its default of ten minutes.
      { limits: { reserveMs, minimumWorkMs: 1_000 } },
    );

    assertPartialSyntax(r);
    assert.deepEqual(
      r.report.findings
        .filter((f) => f.check_id === "syntax.parse")
        .map((f) => f.locations[0]?.path),
      [early],
    );
    assert.equal(r.code, 1);
    assert.ok(
      r.report.run.duration_ms < budgetMs,
      `the Run took ${String(r.report.run.duration_ms)} ms of its ${String(budgetMs)} ms`,
    );
    r.docker.assertNothingLeft();
  },
);
