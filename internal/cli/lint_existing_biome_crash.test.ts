// Seam A without a Docker daemon: what lint.existing makes of a Biome that
// crashed (spec 18, ticket 11, finding L5; stories 28, 45, 46). A diagnostic of
// Biome's internal error category says that the linter failed, not that the
// project is wrong: it is no Finding and never a Gate. The Check ends partial
// when Biome's other diagnostics were read and tool_error when nothing else
// was, with the reason code linter_crashed and Biome's raw output kept.
// `biome-config-error` still comes only from Biome's own diagnostic about its
// configuration.
//
// The reports are written by hand in the two shapes of Biome's JSON reporter
// (2.1 and 2.4 or later); the diagnostic of the internal error category with no
// location is the shape that the audit's scenario describes, and its text is
// invented. The unreadable file is the recording of Biome 2.6.4 that
// internal/checks/testdata/biome holds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";
import {
  artifactOf,
  findingsOf,
  type Full,
  oneExecution,
} from "./suites.testutil.ts";

const lintExisting = "lint.existing";

/** recorded is a report of a real Biome that internal/checks/testdata/biome keeps. */
const recorded = (name: string): string =>
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../checks/testdata/biome",
      name,
    ),
    "utf8",
  );

function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

/** biomeRun runs lint.existing on a copy of a project against a Biome that prints report. */
async function biomeRun(
  t: Parameters<typeof copyProject>[0],
  project: string,
  version: string,
  stdout: string,
): Promise<StandInRun> {
  const original = copyProject(t, project);
  return standInRun(t, ["test", original, "--only", lintExisting], {
    containers: [
      {
        match: { cmd: "node_modules/@biomejs/biome/package.json" },
        stdout: `${version}\n`,
      },
      {
        match: { cmd: "biome lint --reporter=json" },
        exit: 1,
        stdout,
      },
    ],
  });
}

const summary =
  '"summary":{"changed":0,"unchanged":3,"matches":0,"duration":1,"errors":1,"warnings":0,"infos":0,"skipped":0,"suggestedFixesSkipped":0,"diagnosticsNotPrinted":0,"scannerDuration":1}';

const crash =
  '{"severity":"error","message":"Biome encountered an unexpected error and stopped.","category":"internalError/io","advices":[]}';

const noDebugger = (line: number): string =>
  `{"severity":"error","message":"This is an unexpected use of the debugger statement.","category":"lint/suspicious/noDebugger","location":{"path":"src/index.js","start":{"line":${String(line)},"column":3},"end":{"line":${String(line)},"column":12}},"advices":[]}`;

const document = (...diagnostics: string[]): string =>
  `{${summary},"diagnostics":[${diagnostics.join(",")}],"command":"lint"}`;

test("an internal error of Biome and nothing else is no Finding: lint.existing is tool_error with linter_crashed, Biome's raw output is kept and the Run exits 2", async (t) => {
  const stdout = document(crash);

  const r = await biomeRun(t, "project-biome-current", "2.6.4", stdout);

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.deepEqual(
    [e.status, e.reason_code, e.gate, findingsOf(s, lintExisting)],
    ["tool_error", "linter_crashed", 0, []],
  );
  assert.equal(s.findings.length, 0, JSON.stringify(s.findings));
  assert.match(
    reasonOf(r, lintExisting),
    /^Biome 2\.6\.4 reported an internal error while it linted/,
  );
  assert.equal(e.tool?.name, "biome");
  assert.equal(e.tool.exit_code, 1);
  const raw = artifactOf(s, e, "lint-biome.stdout.txt");
  assert.ok(raw, "the raw stdout of Biome is not kept");
  assert.equal(readFileSync(join(r.reportDir, raw.path), "utf8"), stdout);
  assert.ok(artifactOf(s, e, "lint-biome.stderr.txt"));
  assert.ok(reasonOf(r, lintExisting).includes(raw.path));
  assert.equal(r.code, 2);
  r.docker.assertNothingLeft();
});

test("an internal error next to two lint errors gives the two errors as Gates and a partial Check with linter_crashed", async (t) => {
  const stdout = document(noDebugger(2), crash, noDebugger(7));

  const r = await biomeRun(t, "project-biome-current", "2.6.4", stdout);

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.deepEqual(
    [e.status, e.reason_code, e.gate],
    ["partial", "linter_crashed", 2],
  );
  assert.deepEqual(
    findingsOf(s, lintExisting).map((f) => [
      f.rule_id,
      f.locations[0]?.path,
      f.locations[0]?.start?.line,
      f.gate,
    ]),
    [
      ["lint/suspicious/noDebugger", "src/index.js", 2, true],
      ["lint/suspicious/noDebugger", "src/index.js", 7, true],
    ],
  );
  assert.ok(artifactOf(s, e, "lint-biome.stdout.txt"));
  assert.match(reasonOf(r, lintExisting), /internal error/);
  assert.equal(r.code, 1);
  r.docker.assertNothingLeft();
});

test("a Biome 2.1 report with an internal error that has no location is read the same way", async (t) => {
  const crash21 =
    '{"category":"internalError/panic","severity":"fatal","description":"Biome encountered an unexpected error and stopped.","message":[],"advices":{"advices":[]},"tags":[],"source":null}';

  const r = await biomeRun(
    t,
    "project-biome",
    "2.1.2",
    `{"summary":{},"diagnostics":[${crash21}],"command":"lint"}`,
  );

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.deepEqual(
    [e.status, e.reason_code, findingsOf(s, lintExisting)],
    ["tool_error", "linter_crashed", []],
  );
  assert.equal(r.code, 2);
});

test("an internal error of an unreadable file, which the diagnostic names, is no Gate either, whatever the class of the file", async (t) => {
  const stdout = recorded("2.6.4-report-unreadable-file.json");

  const r = await biomeRun(t, "project-biome-current", "2.6.4", stdout);

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.deepEqual(
    [e.status, e.reason_code, e.gate],
    ["partial", "linter_crashed", 1],
  );
  // The symlink diagnostic is a warning of Biome and stays a warning; the
  // debugger statement is the project's only Gate.
  assert.deepEqual(
    findingsOf(s, lintExisting).map((f) => [f.rule_id, f.severity, f.gate]),
    [
      ["lint/suspicious/noDebugger", "error", true],
      ["internalError/fs", "warning", false],
    ],
  );
  assert.equal(r.code, 1);
});

// Biome's own diagnostic about its configuration is the one thing that
// blames the project's configuration, in the report of either shape.

const configError21 =
  '{"category":"deserialize","severity":"error","description":"Found an unknown key `foo`.","message":[],"advices":{"advices":[]},"location":{"path":{"file":"biome.json"},"span":[1,6],"sourceCode":"{\\"foo\\": 1}"},"tags":[],"source":null}';

const configError26 =
  '{"severity":"error","message":"Found an unknown key `foo`.","category":"deserialize","location":{"path":"biome.json","start":{"line":1,"column":2},"end":{"line":1,"column":7}},"advices":[]}';

for (const [shape, project, version, diagnostic] of [
  ["2.1", "project-biome", "2.1.2", configError21],
  ["2.4 and later", "project-biome-current", "2.6.4", configError26],
] as const) {
  test(`Biome's diagnostic about its configuration in the report of Biome ${shape} is still the Gate biome-config-error at the configuration file`, async (t) => {
    const r = await biomeRun(t, project, version, document(diagnostic));

    const s = report(r);
    const e = oneExecution(s, lintExisting);
    assert.deepEqual(
      findingsOf(s, lintExisting).map((f) => [
        f.rule_id,
        f.gate,
        f.locations[0]?.path,
      ]),
      [["biome-config-error", true, "biome.json"]],
    );
    assert.deepEqual([e.status, e.reason_code, e.gate], ["completed", null, 1]);
    assert.equal(r.code, 1);
  });
}
