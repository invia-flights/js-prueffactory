// Seam A without a Docker daemon: what lint.existing makes of ESLint's exit
// code 2 (spec 18, findings L4 and L5, ticket 08). ESLint ends with 2 for four
// different causes, and only a configuration it cannot load is a defect of the
// project: the Gate eslint-failed, whose message shows ESLint's error line. No
// file to lint is a completed Check with a Limitation, a rule that crashed is
// a partial Check with a warning, and a text that no message of the list
// matches is a problem of the tool with the raw output kept.
//
// The stderr samples in internal/checks/testdata/eslint were recorded by
// running `node node_modules/eslint/bin/eslint.js --format json
// --output-file ... .` of ESLint 8.57.1, 9.39.5 and 10.13.0 on invented
// projects (a config with a syntax error, a plugin and a shared config that
// are not installed, a config that fails validation, a config that throws, a
// rule that throws, every file ignored, no file matching). The folder of the
// invented project is /work in them, as in the Run's container. A parser that
// throws is no exit code 2: ESLint reports it as a parsing error of the file
// (9.39.5-result-parser-throws.json is the result file).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import {
  findingsOf,
  type Full,
  limitationOf,
  oneExecution,
} from "./suites.testutil.ts";

const lintExisting = "lint.existing";
const samples = join(import.meta.dirname, "..", "checks", "testdata", "eslint");
const resultFile = "/jspf-lint/eslint.json";

/** sample is the stderr that a real ESLint of the version printed for a case. */
function sample(version: string, name: string): string {
  return readFileSync(join(samples, `${version}-stderr-${name}.txt`), "utf8");
}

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
  version: string,
  run: ContainerAnswer,
  files: Record<string, string> = {},
): ContainerAnswer[] {
  return [
    {
      match: { cmd: "node_modules/eslint/package.json" },
      stdout: `${version}\n`,
    },
    { match: { cmd: "eslint.js --format json" }, ...run },
    { match: { mount: "/jspf-lint:ro" }, files },
  ];
}

/** lintWith runs lint.existing on the project eslint-config-prints with an ESLint that answers as given. */
async function lintWith(
  t: Parameters<typeof copyProject>[0],
  version: string,
  run: ContainerAnswer,
  files: Record<string, string> = {},
): Promise<{ r: StandInRun; s: Full }> {
  const original = copyProject(t, "eslint-config-prints");
  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers(version, run, files),
  });
  return { r, s: report(r) };
}

// --- the configuration cannot be loaded: the Gate eslint-failed ---

// Each row is one real message and the line of it that the Gate shows.
const unloadable: [
  version: string,
  name: string,
  shown: string,
  evidence: string,
][] = [
  [
    "9.39.5",
    "config-syntax-error",
    "SyntaxError: Unexpected token '}'",
    "compileSourceTextModule",
  ],
  [
    "10.13.0",
    "config-syntax-error",
    "SyntaxError: Unexpected token '}'",
    "compileSourceTextModule",
  ],
  [
    "8.57.1",
    "config-syntax-error",
    "Failed to read JSON file at /work/.eslintrc.json:",
    "Cannot read config file",
  ],
  [
    "9.39.5",
    "plugin-not-found",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'eslint-plugin-acme' imported from /work/eslint.config.js",
    "ERR_MODULE_NOT_FOUND",
  ],
  [
    "10.13.0",
    "plugin-not-found",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'eslint-plugin-acme' imported from /work/eslint.config.js",
    "ERR_MODULE_NOT_FOUND",
  ],
  [
    "8.57.1",
    "plugin-not-found",
    'ESLint couldn\'t find the plugin "eslint-plugin-acme".',
    "npm install eslint-plugin-acme@latest",
  ],
  [
    "9.39.5",
    "shared-config-not-found",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@acme/eslint-config' imported from /work/eslint.config.js",
    "ERR_MODULE_NOT_FOUND",
  ],
  [
    "10.13.0",
    "shared-config-not-found",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@acme/eslint-config' imported from /work/eslint.config.js",
    "ERR_MODULE_NOT_FOUND",
  ],
  [
    "8.57.1",
    "shared-config-not-found",
    'ESLint couldn\'t find the config "acme" to extend from. Please check that the name of the config is correct.',
    "was referenced from the config file",
  ],
  [
    "9.39.5",
    "config-fails-validation",
    'Error: Key "rules": Key "semi":',
    "Config.validateRulesConfig",
  ],
  [
    "10.13.0",
    "config-fails-validation",
    'Error: Key "rules": Key "semi":',
    "Config.validateRulesConfig",
  ],
  [
    "8.57.1",
    "config-fails-validation",
    "Error: .eslintrc.json:",
    "ConfigValidator.validateRuleOptions",
  ],
  [
    "9.39.5",
    "config-throws",
    "Error: config says no",
    "file:///work/eslint.config.js:1:7",
  ],
  [
    "10.13.0",
    "config-throws",
    "Error: config says no",
    "file:///work/eslint.config.js:1:7",
  ],
  [
    "9.39.5",
    "config-requires-missing-file",
    "Error: Cannot find module './config/settings.json'",
    "Require stack",
  ],
  [
    "10.13.0",
    "config-requires-missing-file",
    "Error: Cannot find module './config/settings.json'",
    "Require stack",
  ],
  [
    "9.39.5",
    "no-config",
    "ESLint couldn't find an eslint.config.(js|mjs|cjs) file.",
    "migration guide",
  ],
];

for (const [version, name, shown, evidence] of unloadable) {
  test(`ESLint ${version}, ${name}: the Gate eslint-failed shows ESLint's error line, not its version line`, async (t) => {
    const stderr = sample(version, name);

    const { r, s } = await lintWith(t, version, { exit: 2, stderr });

    const e = oneExecution(s, lintExisting);
    assert.equal(e.status, "completed", e.reason ?? "");
    assert.equal(e.gate, 1);
    assert.equal(e.tool?.exit_code, 2);
    const fs = findingsOf(s, lintExisting);
    assert.equal(fs.length, 1, JSON.stringify(fs));
    const f = fs[0];
    assert.equal(f?.rule_id, "eslint-failed");
    assert.equal(f.gate, true);
    assert.equal(f.severity, "error");
    assert.ok(
      f.message.endsWith(
        `its code for a configuration or internal error: ${shown}`,
      ),
      f.message,
    );
    assert.ok(!f.message.includes(`ESLint: ${version}`), f.message);
    assert.ok(f.evidence[0]?.text.includes(evidence), f.evidence[0]?.text);
    assert.equal(r.code, 1, r.stderr);
    r.docker.assertNothingLeft();
  });
}

// --- no file to lint: completed, no Finding, a Limitation ---

const noFiles: [version: string, name: string][] = [
  ["9.39.5", "all-files-ignored"],
  ["10.13.0", "all-files-ignored"],
  ["8.57.1", "no-files-found"],
  ["9.39.5", "no-files-found"],
  ["10.13.0", "no-files-found"],
];

for (const [version, name] of noFiles) {
  test(`ESLint ${version}, ${name}: no Gate, no Finding and the Limitation lint_no_files; the Run exits 0`, async (t) => {
    const stderr = sample(version, name);

    const { r, s } = await lintWith(t, version, { exit: 2, stderr });

    const e = oneExecution(s, lintExisting);
    assert.equal(e.status, "completed", e.reason ?? "");
    assert.equal(e.gate, 0);
    assert.deepEqual(findingsOf(s, lintExisting), []);
    const l = limitationOf(s, "lint_no_files");
    assert.equal(
      l?.message,
      "ESLint found no file to lint in . with the project's configuration.",
    );
    assert.equal(l.check_id, lintExisting);
    assert.equal(r.code, 0, r.stderr);
    r.docker.assertNothingLeft();
  });
}

// --- a rule crashed: partial, a warning that names the rule and the file ---

for (const version of ["9.39.5", "10.13.0", "8.57.1"]) {
  test(`ESLint ${version}, a rule that throws: partial with linter_crashed and the warning eslint-rule-crashed, no Gate`, async (t) => {
    const stderr = sample(version, "rule-throws");

    const { r, s } = await lintWith(t, version, { exit: 2, stderr });

    const e = oneExecution(s, lintExisting);
    assert.equal(e.status, "partial", e.reason ?? "");
    assert.equal(e.reason_code, "linter_crashed");
    assert.equal(e.gate, 0);
    const fs = findingsOf(s, lintExisting);
    assert.equal(fs.length, 1, JSON.stringify(fs));
    const f = fs[0];
    assert.equal(f?.rule_id, "eslint-rule-crashed");
    assert.equal(f.severity, "warning");
    assert.equal(f.gate, false);
    const rule = version === "8.57.1" ? "boom" : "acme/no-boom";
    const file = version === "8.57.1" ? ".eslintrc.js" : "src/index.js";
    assert.ok(f.message.includes(`rule ${rule}`), f.message);
    assert.ok(f.message.includes(`linted ${file}`), f.message);
    assert.ok(f.evidence[0]?.text.includes("boom in rule"));
    assert.equal(f.evidence[0]?.trust, "untrusted_data");
    assert.equal(r.code, 2, r.stderr);
    r.docker.assertNothingLeft();
  });
}

test("the Findings that ESLint wrote before it crashed are kept next to the warning", async (t) => {
  const stderr = sample("9.39.5", "rule-throws");
  const written = JSON.stringify([
    {
      filePath: "/work/src/other.js",
      messages: [
        {
          ruleId: "no-unused-vars",
          severity: 2,
          message: "'unused' is assigned a value but never used.",
          line: 1,
          column: 7,
        },
      ],
      errorCount: 1,
    },
  ]);

  const { r, s } = await lintWith(
    t,
    "9.39.5",
    { exit: 2, stderr },
    { [resultFile]: written },
  );

  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "partial", e.reason ?? "");
  assert.equal(e.reason_code, "linter_crashed");
  assert.deepEqual(
    findingsOf(s, lintExisting)
      .map((f) => [f.rule_id, f.gate])
      .sort(),
    [
      ["eslint-rule-crashed", false],
      ["no-unused-vars", true],
    ],
  );
  assert.equal(r.code, 1, "the error in Source code is a Gate");
});

test("a rule and a file with unusual characters are not shown in the message, only in the Evidence", async (t) => {
  const stderr = [
    "",
    "Oops! Something went wrong! :(",
    "",
    "ESLint: 9.39.5",
    "",
    "Error: boom",
    "Occurred while linting /work/src/`[evil](http://x.test)`.js:3",
    'Rule: "acme/`bad`"',
    "    at Program (/work/eslint.config.js:8:21)",
    "",
  ].join("\n");

  const { s } = await lintWith(t, "9.39.5", { exit: 2, stderr });

  const f = findingsOf(s, lintExisting)[0];
  assert.equal(f?.rule_id, "eslint-rule-crashed");
  assert.ok(!f.message.includes("evil"), f.message);
  assert.ok(!f.message.includes("`"), f.message);
  assert.ok(f.message.includes("(path with unusual characters)"), f.message);
  assert.ok(f.evidence[0]?.text.includes("evil"));
});

// --- anything else: a problem of the tool ---

test("stderr that no message of the list matches is tool_error with lint_failed_unrecognized, no Gate and the raw output as artifacts", async (t) => {
  const stderr =
    "\nOops! Something went wrong! :(\n\nESLint: 9.39.5\n\nthe flux capacitor is out of range\n";

  const { r, s } = await lintWith(t, "9.39.5", {
    exit: 2,
    stdout: "some output\n",
    stderr,
  });

  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "tool_error", e.reason ?? "");
  assert.equal(e.reason_code, "lint_failed_unrecognized");
  assert.equal(e.gate, 0);
  assert.deepEqual(findingsOf(s, lintExisting), []);
  assert.match(e.reason ?? "", /exited with 2/);
  assert.match(e.reason ?? "", /lint-eslint\.stderr\.txt/);
  assert.equal(artifactText(r, s, "lint-eslint.stderr.txt"), stderr);
  assert.equal(artifactText(r, s, "lint-eslint.stdout.txt"), "some output\n");
  assert.equal(r.code, 2, r.stderr);
  r.docker.assertNothingLeft();
});

test("an exit code 2 without a message is tool_error too, not a Gate", async (t) => {
  const { s } = await lintWith(t, "10.13.0", { exit: 2 });

  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "tool_error", e.reason ?? "");
  assert.equal(e.reason_code, "lint_failed_unrecognized");
  assert.deepEqual(findingsOf(s, lintExisting), []);
});

// --- what the project's configuration prints is not ESLint's message ---

test("a configuration that prints a no-files sentence to stderr before it fails to load is still the Gate eslint-failed", async (t) => {
  const stderr =
    'No files matching "x" were found.\n' +
    sample("9.39.5", "config-syntax-error");

  const { r, s } = await lintWith(t, "9.39.5", { exit: 2, stderr });

  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "completed", e.reason ?? "");
  assert.equal(e.gate, 1);
  assert.equal(findingsOf(s, lintExisting)[0]?.rule_id, "eslint-failed");
  assert.equal(limitationOf(s, "lint_no_files"), undefined);
  assert.equal(r.code, 1, r.stderr);
});

// --- trusted fields hold fixed words and a short quote ---

test("the Gate eslint-failed quotes ESLint's line without control characters, and the Run repairs no trusted field", async (t) => {
  const stderr =
    "\nOops! Something went wrong! :(\n\nESLint: 9.39.5\n\n" +
    "Error: Cannot find module './a‮b\u0007c'\n";

  const { s } = await lintWith(t, "9.39.5", { exit: 2, stderr });

  const f = findingsOf(s, lintExisting)[0];
  assert.equal(f?.rule_id, "eslint-failed");
  assert.ok(f.message.endsWith("Error: Cannot find module './abc'"), f.message);
});

test("lint_failed_unrecognized quotes one short line of ESLint's message, not the tail of the stderr", async (t) => {
  const stderr =
    "\nOops! Something went wrong! :(\n\nESLint: 9.39.5\n\n" +
    `the flux capacitor ‮is out of range ${"x".repeat(1500)}\n` +
    `${"stack line\n".repeat(200)}the last line\n`;

  const { r, s } = await lintWith(t, "9.39.5", { exit: 2, stderr });

  const e = oneExecution(s, lintExisting);
  assert.equal(e.reason_code, "lint_failed_unrecognized");
  const reason = e.reason ?? "";
  assert.ok(reason.length < 450, `${String(reason.length)}: ${reason}`);
  assert.ok(reason.includes("the flux capacitor is out of range"), reason);
  assert.ok(!reason.includes("last line"), reason);
  assert.ok(!reason.includes("‮"), reason);
  assert.match(reason, /lint-eslint\.stderr\.txt/);
  assert.equal(artifactText(r, s, "lint-eslint.stderr.txt"), stderr);
});
