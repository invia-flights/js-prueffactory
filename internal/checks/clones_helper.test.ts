// js/clones.js and js/depcruise.js against a stand-in for the tool that writes
// the report a test states (spec checks-find-what-they-say, ticket 15, finding
// Q6): a report that is no JSON, or JSON of another shape, is not turned into a
// group error. The helper says so (`unreadable`) and hands the raw report on,
// so that the Check ends tool_output_unreadable. No Docker and no toolset
// package: the tool is a script of this test. The helpers against the real
// tools are in clones.toolset.test.ts and modules_cycles.toolset.test.ts.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { runHelper } from "../testkit/toolset.testutil.ts";

/** answer is what a helper printed, decoded. */
type Answer = Record<string, unknown>;

/**
 * runClonesHelper runs js/clones.js on one file with a stand-in jscpd that
 * writes `report` as its JSON report, or ends with `exit`.
 */
function runClonesHelper(
  t: TestContext,
  report: string,
  exit = 0,
): { groups: Answer[]; jscpdArgs: string[] } {
  const root = tempDir(t);
  const tool = tempDir(t);
  writeFiles(root, { "src/a.js": "module.exports = 1;\n" });
  writeFiles(tool, {
    "report.txt": report,
    "jscpd.js": `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      if (args[0] === "--version") {
        console.log("jscpd 9.9.9");
        process.exit(0);
      }
      const out = args[args.indexOf("--output") + 1];
      fs.writeFileSync(
        path.join(__dirname, "args.json"),
        JSON.stringify(args),
      );
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(
        path.join(out, "jscpd-report.json"),
        fs.readFileSync(path.join(__dirname, "report.txt")),
      );
      process.exit(${String(exit)});
    `,
  });
  const run = runHelper(
    t,
    "clones.js",
    JSON.stringify({
      jscpd: join(tool, "jscpd.js"),
      root,
      groups: [
        { name: "source", files: ["src/a.js"] },
        { name: "test", files: [] },
      ],
    }),
  );
  assert.equal(run.status, 0, run.stderr);
  const answer = JSON.parse(run.stdout.toString("utf8")) as {
    groups: Answer[];
  };
  const jscpdArgs = JSON.parse(
    readFileSync(join(tool, "args.json"), "utf8"),
  ) as string[];
  return { groups: answer.groups, jscpdArgs };
}

const goodReport = JSON.stringify({
  statistics: { total: { percentage: 12.5, duplicatedLines: 5, lines: 40 } },
  duplicates: [
    {
      lines: 6,
      tokens: 61,
      fragment: "const a = 1;",
      firstFile: { name: "/x/src/a.js", start: 1, end: 6 },
      secondFile: { name: "/x/src/b.js", start: 3, end: 8 },
    },
  ],
});

void test("jscpd's report is read when it has the documented shape", (t) => {
  const [source] = runClonesHelper(t, goodReport).groups;
  assert.equal(source?.error, undefined);
  assert.equal(source?.unreadable, undefined);
  assert.equal(source?.percentage, 12.5);
  assert.equal((source.clones as unknown[]).length, 1);
});

// Spec report-contract, ticket 20, finding Q15: the thresholds are ours, so a
// new jscpd release cannot change them silently.
void test("the helper passes jscpd the four thresholds itself: 50 tokens, 5 lines, mode mild, files above 1 MiB skipped", (t) => {
  const { jscpdArgs } = runClonesHelper(t, goodReport);
  const valueOf = (flag: string): string | undefined => {
    const at = jscpdArgs.indexOf(flag);
    return at < 0 ? undefined : jscpdArgs[at + 1];
  };
  assert.equal(valueOf("--min-tokens"), "50");
  assert.equal(valueOf("--min-lines"), "5");
  assert.equal(valueOf("--mode"), "mild");
  assert.equal(valueOf("--max-size"), "1048576");
});

void test("a report that is no JSON is handed on as it is, marked not_json, and is no group error", (t) => {
  const [source, test] = runClonesHelper(
    t,
    "<html>502 Bad Gateway</html>\n",
  ).groups;
  assert.equal(source?.unreadable, "not_json");
  assert.equal(source.raw, "<html>502 Bad Gateway</html>\n");
  assert.equal(source.error, undefined);
  assert.deepEqual(source.clones, []);
  assert.equal(test?.unreadable, undefined, "the group without files");
});

for (const [what, report] of [
  ["a list", "[]"],
  ["an object without statistics", `{"duplicates":[]}`],
  [
    "totals of the wrong type",
    `{"statistics":{"total":{"percentage":"12","duplicatedLines":5,"lines":4}},"duplicates":[]}`,
  ],
  [
    "duplicates that are no list",
    `{"statistics":{"total":{"percentage":1,"duplicatedLines":5,"lines":4}},"duplicates":"many"}`,
  ],
  [
    "a duplicate without its second file",
    `{"statistics":{"total":{"percentage":1,"duplicatedLines":5,"lines":4}},"duplicates":[{"lines":6,"tokens":6,"firstFile":{"name":"a","start":1,"end":2}}]}`,
  ],
  [
    "a duplicate with a position that is no number",
    `{"statistics":{"total":{"percentage":1,"duplicatedLines":5,"lines":4}},"duplicates":[{"lines":6,"tokens":6,"firstFile":{"name":"a","start":"1","end":2},"secondFile":{"name":"b","start":1,"end":2}}]}`,
  ],
] as const) {
  void test(`jscpd's report that is ${what} is handed on, marked other_shape, and is no group error`, (t) => {
    const [source] = runClonesHelper(t, report).groups;
    assert.equal(source?.unreadable, "other_shape");
    assert.equal(source.raw, report);
    assert.equal(source.error, undefined);
    assert.deepEqual(source.clones, []);
  });
}

void test("an unreadable report is handed on cut at 4 MiB", (t) => {
  const report = "x".repeat(5 * 1024 * 1024);
  const [source] = runClonesHelper(t, report).groups;
  assert.equal(source?.unreadable, "not_json");
  assert.equal((source.raw as string).length, 4 * 1024 * 1024);
});

void test("a jscpd that fails keeps being a group error, with its output", (t) => {
  const [source] = runClonesHelper(t, "", 3).groups;
  assert.equal(source?.unreadable, undefined);
  assert.equal(typeof source?.error, "string");
  assert.notEqual(source?.error, "");
});

// --- js/depcruise.js ---

/**
 * runCruiseHelper runs js/depcruise.js on one file with a stand-in
 * dependency-cruiser that writes `report` where --output-to says.
 */
function runCruiseHelper(t: TestContext, report: string): Answer {
  const root = tempDir(t);
  const tool = tempDir(t);
  mkdirSync(join(root, "src"));
  writeFiles(root, { "src/a.js": "module.exports = 1;\n" });
  writeFiles(tool, {
    "report.txt": report,
    "depcruise.js": `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      fs.writeFileSync(
        args[args.indexOf("--output-to") + 1],
        fs.readFileSync(path.join(__dirname, "report.txt")),
      );
    `,
  });
  const run = runHelper(
    t,
    "depcruise.js",
    JSON.stringify({
      depcruise: join(tool, "depcruise.js"),
      config: join(tool, "unused.json"),
      root,
      files: ["src/a.js"],
    }),
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.toString("utf8")) as Answer;
}

void test("dependency-cruiser's report is read when it has the documented shape", (t) => {
  const answer = runCruiseHelper(
    t,
    JSON.stringify({
      summary: {
        violations: [],
        totalCruised: 1,
        environment: { version: "9.9.9" },
      },
      modules: [
        {
          source: "src/a.js",
          dependencies: [{ module: "./b.js", resolved: "src/b.js" }],
        },
      ],
    }),
  );
  assert.equal(answer.unreadable, undefined);
  assert.equal(answer.error, undefined);
  assert.equal(answer.version, "9.9.9");
  assert.equal(answer.total_cruised, 1);
});

void test("a cruise report that is no JSON is handed on as it is, marked not_json, and is no error", (t) => {
  const answer = runCruiseHelper(t, "Error: cannot cruise\n");
  assert.equal(answer.unreadable, "not_json");
  assert.equal(answer.raw, "Error: cannot cruise\n");
  assert.equal(answer.error, undefined);
  assert.deepEqual(answer.violations, []);
});

for (const [what, report] of [
  ["a list", "[]"],
  ["an object without a summary", `{"modules":[]}`],
  ["a summary without violations", `{"summary":{},"modules":[]}`],
  [
    "modules that are no list",
    `{"summary":{"violations":[]},"modules":"none"}`,
  ],
  [
    "a module without a source",
    `{"summary":{"violations":[]},"modules":[{"dependencies":[]}]}`,
  ],
  [
    "a dependency without a module name",
    `{"summary":{"violations":[]},"modules":[{"source":"a.js","dependencies":[{"resolved":"b.js"}]}]}`,
  ],
] as const) {
  void test(`a cruise report that is ${what} is handed on, marked other_shape, and is no error`, (t) => {
    const answer = runCruiseHelper(t, report);
    assert.equal(answer.unreadable, "other_shape");
    assert.equal(answer.raw, report);
    assert.equal(answer.error, undefined);
  });
}
