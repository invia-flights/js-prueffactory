// What lint.existing makes of the output of Biome 2.x (spec "Trustworthy
// gates", ticket 06). The recorded files in testdata/biome/ are what Biome
// 2.1.2 and 2.6.4 printed for the same sources (project-biome-current): the
// JSON reporter of 2.1 writes a location whose path is an object and a byte
// span, the one of 2.4 and later a plain path and start and end positions.
// Biome's own configuration diagnostics are the only text that blames the
// project's configuration; output that cannot be read is a tool problem.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  type Finding,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
} from "../resultset/types.ts";
import { biomeReport } from "./lint_existing_parse.ts";
import {
  cr,
  isVersionQuery,
  lint,
  lintTree,
  ok,
  withFakeLinters,
} from "./lint_existing.testutil.ts";
import { maxRawOutputBytes, UnreadableOutput } from "./tool_output.ts";

const recorded = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "testdata", "biome", name));

const biomeFiles = {
  "package.json": '{"devDependencies":{"@biomejs/biome":"2.6.4"}}',
  "biome.json": "{}\n",
  "src/index.js": "1;\n",
  "test/index.test.js": "1;\n",
};

/** where is what a user reads of a Finding: its rule, place, severity and Gate. */
const where = (f: Finding): (string | number | boolean | null)[] => [
  f.rule_id,
  f.locations[0]?.path ?? null,
  f.locations[0]?.start?.line ?? null,
  f.locations[0]?.start?.column ?? null,
  f.severity,
  f.gate,
];

// Both versions found the same three things in the same sources: a warning
// and an error in Source code and the same error in Test code. The positions
// are the ones of a reader of the files.
const sameThreeFindings = [
  ["lint/suspicious/noConsole", "src/index.js", 3, 3, "warning", false],
  ["lint/suspicious/noDebugger", "src/index.js", 2, 3, "error", true],
  ["lint/suspicious/noDebugger", "test/index.test.js", 4, 3, "error", false],
];

for (const [version, file] of [
  ["2.1.2", "2.1.2-report.json"],
  ["2.6.4", "2.6.4-report.json"],
]) {
  test(`the JSON report of Biome ${version ?? ""} gives the Findings at their line and column`, (t) => {
    const input = lintTree(t, biomeFiles);

    const findings = biomeReport(input, recorded(file ?? "")).findings;

    assert.deepEqual(findings.map(where), sameThreeFindings);
  });
}

test("the deprecation notice that Biome 2.6 prints about biome.json is a note without a Gate and no configuration error", (t) => {
  const input = lintTree(t, biomeFiles);

  const findings = biomeReport(
    input,
    recorded("2.6.4-report-deprecated-key.json"),
  ).findings;

  assert.deepEqual(
    findings.map(where).filter((w) => w[1] === "biome.json"),
    [["deserialize", "biome.json", 4, 13, "note", false]],
  );
  assert.deepEqual(
    findings.filter((f) => f.rule_id === "biome-config-error"),
    [],
  );
});

test("a configuration diagnostic of the error level in the JSON report is the Gate biome-config-error", (t) => {
  const input = lintTree(t, biomeFiles);
  // The shape of Biome 2.6; Biome 2.1 to 2.6 stop before they print a report
  // when the configuration is wrong, so this is built from the documented
  // category and not recorded.
  const report = JSON.stringify({
    summary: {},
    diagnostics: [
      {
        severity: "error",
        message:
          "enabled has an incorrect type, expected a boolean, but received a string.",
        category: "deserialize",
        location: {
          path: "biome.json",
          start: { line: 3, column: 23 },
          end: { line: 3, column: 35 },
        },
        advices: [],
      },
      {
        severity: "warning",
        message: "Don't use console.",
        category: "lint/suspicious/noConsole",
        location: {
          path: "src/index.js",
          start: { line: 3, column: 3 },
          end: { line: 3, column: 14 },
        },
        advices: [],
      },
    ],
    command: "lint",
  });

  const findings = biomeReport(input, Buffer.from(report)).findings;

  assert.deepEqual(
    findings.map((f) => [f.rule_id, f.gate, f.severity, f.locations[0]?.path]),
    [
      ["biome-config-error", true, "error", "biome.json"],
      ["lint/suspicious/noConsole", false, "warning", "src/index.js"],
    ],
  );
  assert.ok(
    findings[0]?.evidence[0]?.text.includes("incorrect type"),
    "Biome's own diagnostic is the Evidence",
  );
});

// --- the run ---

/** biomeRun answers the version query and the lint run of a stood-in Biome. */
function biomeRun(
  t: Parameters<typeof lintTree>[0],
  answer: ReturnType<typeof cr>,
) {
  const input = lintTree(t, biomeFiles);
  const fake = withFakeLinters(t, (cmd) =>
    isVersionQuery(cmd) ? ok("2.6.4\n") : answer,
  );
  return { input, fake };
}

const rawPath = (contextID: string, call: string, stream: string): string =>
  `artifacts/lint.existing/${contextID}/${call}.${stream}.txt`;

const rawOf = (
  arts: { path: string; content?: Uint8Array | null }[] | undefined,
  path: string,
): string | undefined => {
  const a = (arts ?? []).find((x) => x.path === path);
  return a?.content == null ? undefined : Buffer.from(a.content).toString();
};

const recordedReport = recorded("2.6.4-report.json").toString();
const deprecationOnStderr = recorded(
  "2.6.4-stderr-deprecated-key.txt",
).toString();
const rejectedConfiguration = recorded(
  "2.6.4-stderr-rejected-configuration.txt",
).toString();

const unreadable: Record<
  string,
  { exitCode: number; stdout: string; stderr: string }
> = {
  "no output at all with exit code 0": { exitCode: 0, stdout: "", stderr: "" },
  "no output at all with exit code 1": {
    exitCode: 1,
    stdout: "",
    stderr: "Biome did not say why\n",
  },
  "plain text instead of a report": {
    exitCode: 0,
    stdout: "Biome has nothing to say about this project\n",
    stderr: "",
  },
  "a JSON document of another shape": {
    exitCode: 1,
    stdout: '{"results":[{"file":"src/index.js","problems":[]}]}',
    stderr: "",
  },
  "diagnostics without a severity": {
    exitCode: 1,
    stdout: '{"diagnostics":[{"category":"lint/x","message":"m"}]}',
    stderr: "",
  },
  "a category of another type": {
    exitCode: 1,
    stdout: '{"diagnostics":[{"category":5,"severity":"error"}]}',
    stderr: "",
  },
  "a location in a shape that neither Biome 2.1 nor 2.6 writes": {
    exitCode: 1,
    stdout:
      '{"diagnostics":[{"severity":"error","category":"lint/x","message":"m","location":{"path":{"file":"a.js"},"span":{"start":1,"end":2}}}]}',
    stderr: "",
  },
  "a truncated report": {
    exitCode: 1,
    stdout: recordedReport.slice(0, 300),
    stderr: "",
  },
  "an unreadable report next to a deprecation notice": {
    // A reading problem must not be taken for a configuration error because
    // the same Biome also printed a diagnostic about biome.json.
    exitCode: 1,
    stdout: '{"summary":{},"issues":[]}',
    stderr: deprecationOnStderr,
  },
  "an unreadable report next to a rejected configuration": {
    // Biome that printed a report got as far as linting.
    exitCode: 1,
    stdout: '{"summary":{},"issues":[]}',
    stderr: rejectedConfiguration,
  },
  "a rejected configuration at exit code 0": {
    exitCode: 0,
    stdout: "",
    stderr: rejectedConfiguration,
  },
  "a deprecation notice and nothing else": {
    exitCode: 1,
    stdout: "",
    stderr: deprecationOnStderr,
  },
};

for (const [what, answer] of Object.entries(unreadable)) {
  test(`Biome output that cannot be read is a tool problem with the raw output kept: ${what}`, async (t) => {
    const { input } = biomeRun(
      t,
      cr({
        exitCode: answer.exitCode,
        stdout: Buffer.from(answer.stdout),
        stderr: Buffer.from(answer.stderr),
      }),
    );

    const res = await lint(input);

    assert.deepEqual(
      [res.status, res.reasonCode],
      [StatusToolError, "tool_output_unreadable"],
      res.reason ?? "",
    );
    assert.deepEqual(res.findings ?? [], [], "no Finding about the project");
    const id = input.context.id;
    assert.equal(
      rawOf(res.artifacts, rawPath(id, "lint-biome", "stdout")),
      answer.stdout,
    );
    assert.equal(
      rawOf(res.artifacts, rawPath(id, "lint-biome", "stderr")),
      answer.stderr,
    );
    for (const a of res.artifacts ?? []) {
      if (a.path.endsWith(".stdout.txt") || a.path.endsWith(".stderr.txt")) {
        assert.equal(a.maxBytes, maxRawOutputBytes, a.path);
      }
    }
    assert.ok(
      (res.reason ?? "").includes(rawPath(id, "lint-biome", "stdout")),
      `the reason names the artifact: ${res.reason ?? ""}`,
    );
  });
}

const configDiagnostics: Record<string, [file: string, message: string]> = {
  "a value of the wrong type": [
    "2.6.4-stderr-rejected-configuration.txt",
    "enabled has an incorrect type, expected a boolean, but received a string.",
  ],
  "an unknown key": [
    "2.6.4-stderr-unknown-key.txt",
    "Found an unknown key `bogusKey`.",
  ],
  "a syntax error in biome.json": [
    "2.6.4-stderr-broken-syntax.txt",
    "Expected a property but instead found '}'.",
  ],
  "an extended file that is missing": [
    "2.6.4-stderr-missing-extends.txt",
    "No such file or directory (os error 2)",
  ],
};

for (const [what, [file, message]] of Object.entries(configDiagnostics)) {
  test(`Biome's own diagnostic about its configuration is a Gate with that diagnostic as Evidence: ${what}`, async (t) => {
    const stderr = recorded(file).toString();
    const { input } = biomeRun(
      t,
      cr({ exitCode: 1, stderr: Buffer.from(stderr) }),
    );

    const res = await lint(input);

    assert.equal(res.status, StatusCompleted);
    assert.equal(res.findings?.length, 1);
    const f = res.findings[0];
    assert.ok(f);
    assert.deepEqual(
      [f.rule_id, f.gate, f.severity, f.locations[0]?.path],
      ["biome-config-error", true, "error", "biome.json"],
    );
    assert.ok(f.message.endsWith(message), f.message);
    const evidence = f.evidence[0];
    assert.ok(evidence);
    assert.ok(evidence.text.startsWith(stderr.slice(0, 40)));
    assert.ok(evidence.text.includes(message), evidence.text);
    assert.equal(evidence.trust, "untrusted_data");
    assert.equal(res.artifacts?.length, 1, "only the record of the linters");
  });
}

test("Biome that prints a deprecation notice next to a readable report is not blamed for its configuration", async (t) => {
  const { input } = biomeRun(
    t,
    cr({
      exitCode: 1,
      stdout: recorded("2.6.4-report-deprecated-key.json"),
      stderr: Buffer.from(deprecationOnStderr),
    }),
  );

  const res = await lint(input);

  assert.equal(res.status, StatusCompleted);
  assert.deepEqual(
    (res.findings ?? []).filter((f) => f.rule_id === "biome-config-error"),
    [],
  );
  assert.equal(res.findings?.filter((f) => f.gate).length, 1);
});

test("an unreadable report after the retry without VCS keeps the raw output of the retry", async (t) => {
  const input = lintTree(t, biomeFiles);
  const noIgnoreFile = recorded("2.6.4-stderr-missing-ignore-file.txt");
  const fake = withFakeLinters(t, (cmd) => {
    if (isVersionQuery(cmd)) {
      return ok("2.6.4\n");
    }
    if (cmd.includes("--vcs-enabled=false")) {
      return cr({
        stdout: Buffer.from("not a report"),
        stderr: Buffer.from("retry stderr"),
      });
    }
    return cr({ exitCode: 1, stderr: noIgnoreFile });
  });

  const res = await lint(input);

  assert.equal(fake.count("biome lint"), 2, "the run and one retry");
  assert.deepEqual(
    [res.status, res.reasonCode, res.findings ?? []],
    [StatusToolError, "tool_output_unreadable", []],
  );
  const id = input.context.id;
  assert.equal(
    rawOf(res.artifacts, rawPath(id, "lint-biome-novcs", "stdout")),
    "not a report",
  );
  assert.equal(
    rawOf(res.artifacts, rawPath(id, "lint-biome", "stdout")),
    undefined,
    "the first run was no unreadable output: Biome said why it could not start",
  );
});

test("Biome's real message about a missing ignore file still leads to the retry without VCS", async (t) => {
  const input = lintTree(t, biomeFiles);
  const fake = withFakeLinters(t, (cmd) => {
    if (isVersionQuery(cmd)) {
      return ok("2.6.4\n");
    }
    if (cmd.includes("--vcs-enabled=false")) {
      return cr({ exitCode: 1, stdout: recorded("2.6.4-report.json") });
    }
    return cr({
      exitCode: 1,
      stderr: recorded("2.6.4-stderr-missing-ignore-file.txt"),
    });
  });

  const res = await lint(input);

  assert.equal(fake.count("biome lint"), 2);
  assert.equal(res.status, StatusCompleted);
  assert.deepEqual((res.findings ?? []).map(where), sameThreeFindings);
  assert.equal(res.limitations?.[0]?.reason_code, "biome_vcs_disabled");
});

test("when ESLint could be read and Biome could not, the result is partial and keeps the ESLint Findings", async (t) => {
  const input = lintTree(t, {
    "package.json":
      '{"devDependencies":{"eslint":"^9","@biomejs/biome":"2.6.4"}}',
    "eslint.config.js": "export default [];\n",
  });
  withFakeLinters(t, (cmd) => {
    if (isVersionQuery(cmd)) {
      return ok("9.39.0\n");
    }
    if (cmd.join(" ").includes("eslint.js")) {
      return cr({
        exitCode: 1,
        stdout: Buffer.from(
          '[{"filePath":"/work/a.js","messages":[{"ruleId":"no-undef","severity":2,"message":"m","line":1,"column":1}]}]',
        ),
      });
    }
    return cr({ stdout: Buffer.from("plain text") });
  });

  const res = await lint(input);

  assert.deepEqual(
    [res.status, res.reasonCode],
    [StatusPartial, "tool_output_unreadable"],
  );
  assert.deepEqual(
    (res.findings ?? []).map((f) => f.evidence[0]?.origin),
    ["eslint"],
  );
});

test("ESLint output that cannot be read is a tool problem with the raw output kept", async (t) => {
  const input = lintTree(t, {
    "package.json": '{"devDependencies":{"eslint":"^9"}}',
    "eslint.config.js": "export default [];\n",
  });
  withFakeLinters(t, (cmd) =>
    isVersionQuery(cmd)
      ? ok("9.39.0\n")
      : cr({
          exitCode: 1,
          // What the configuration printed, and the file ESLint wrote.
          stdout: Buffer.from("loading config"),
          stderr: Buffer.from("tail"),
          resultFile: {
            bytes: Buffer.from("Oops! Something went wrong!"),
            cut: false,
          },
        }),
  );

  const res = await lint(input);

  assert.deepEqual(
    [res.status, res.reasonCode, res.findings ?? []],
    [StatusToolError, "tool_output_unreadable", []],
  );
  const id = input.context.id;
  assert.equal(
    rawOf(res.artifacts, rawPath(id, "lint-eslint", "stdout")),
    "loading config",
  );
  assert.equal(
    rawOf(
      res.artifacts,
      `artifacts/lint.existing/${id}/lint-eslint.result.json`,
    ),
    "Oops! Something went wrong!",
  );
  assert.equal(
    rawOf(res.artifacts, rawPath(id, "lint-eslint", "stderr")),
    "tail",
  );
});

// --- the shapes of a diagnostic's location ---
//
// The two recordings 2.1.2-report-unreadable-file.json and
// 2.6.4-report-unreadable-file.json were made by running
// `biome lint --vcs-enabled=false --reporter=json .` of Biome 2.1.2 and 2.6.4
// (npm packages @biomejs/biome at those exact versions, run with Node 26 on
// macOS) in a folder with biome.json {"files":{"includes":["**/*.js"]},
// "linter":{"enabled":true}}, src/index.js with a `debugger;` statement, a
// dangling symbolic link src/dangling.js and a file src/unreadable.js with the
// mode 000. Biome prints a diagnostic about a file as a whole, with no place in
// it: 2.1 as a location with a path and `"span":null`, 2.4 and later as a
// location with a path and the position 0:0.
//
// The documents below the recordings are built by hand: Biome never prints
// them, they are the other ways a document can fail to be the report that
// Biome documents, one for each check of the reader.

test("a warning about a whole file has no place in Biome 2.1's report: it is a Finding of its rule at the file, without a line, and an error of the internal error category is a crash of Biome, no Finding", (t) => {
  const input = lintTree(t, biomeFiles);

  const report = biomeReport(
    input,
    recorded("2.1.2-report-unreadable-file.json"),
  );

  assert.deepEqual(report.findings.map(where), [
    ["internalError/fs", "src/dangling.js", null, null, "warning", false],
    ["lint/suspicious/noDebugger", "src/index.js", 2, 3, "error", true],
  ]);
  // The file that Biome cannot read is a failure of Biome or of the Run, also
  // when the file is Source code: it was a Gate before spec 18 (finding L5).
  assert.equal(report.crashes, 1);
});

test("the same diagnostics in Biome 2.6's report, with the position 0:0, are read the same way", (t) => {
  const input = lintTree(t, biomeFiles);

  const report = biomeReport(
    input,
    recorded("2.6.4-report-unreadable-file.json"),
  );

  assert.deepEqual(report.findings.map(where), [
    ["internalError/fs", "src/dangling.js", null, null, "warning", false],
    ["lint/suspicious/noDebugger", "src/index.js", 2, 3, "error", true],
  ]);
  assert.equal(report.crashes, 1);
});

test("an error of the internal error category without a location is a crash and no Finding, whatever its severity word", (t) => {
  const input = lintTree(t, biomeFiles);
  const report = JSON.stringify({
    diagnostics: [
      { severity: "error", category: "internalError/io", message: "a" },
      { severity: "fatal", category: "internalError/panic", message: "b" },
      { severity: "warning", category: "internalError/fs", message: "c" },
    ],
  });

  const got = biomeReport(input, Buffer.from(report));

  assert.deepEqual(got.findings.map(where), [
    ["internalError/fs", "package.json", null, null, "warning", false],
  ]);
  assert.equal(got.crashes, 2);
});

test("a diagnostic of Biome 2.4 and later with a path and no start is a Finding at its file, without a line", (t) => {
  const input = lintTree(t, biomeFiles);
  const report = JSON.stringify({
    diagnostics: [
      {
        severity: "error",
        message: "m",
        category: "lint/suspicious/noDebugger",
        location: { path: "src/index.js" },
        advices: [],
      },
    ],
  });

  const findings = biomeReport(input, Buffer.from(report)).findings;

  assert.deepEqual(findings.map(where), [
    ["lint/suspicious/noDebugger", "src/index.js", null, null, "error", true],
  ]);
});

test("a diagnostic of Biome without any location is a Finding at the package.json", (t) => {
  const input = lintTree(t, biomeFiles);
  const report = JSON.stringify({
    diagnostics: [{ severity: "warning", category: "lint/x", message: "m" }],
  });

  const findings = biomeReport(input, Buffer.from(report)).findings;

  assert.deepEqual(findings.map(where), [
    ["lint/x", "package.json", null, null, "warning", false],
  ]);
});

const location = (l: unknown): string =>
  JSON.stringify({
    diagnostics: [{ severity: "error", category: "lint/x", location: l }],
  });

// Each document fails one check of the reader. message is the part of the
// reader's own text that names the check.
const malformed: Record<string, [document: string, message: string]> = {
  "a diagnostic that is a number": [
    '{"diagnostics":[1]}',
    "diagnostics[0] is not an object",
  ],
  "a description that is a number": [
    '{"diagnostics":[{"severity":"error","description":5}]}',
    "diagnostics[0].description is not a string",
  ],
  "a location that is a string": [
    location("src/index.js"),
    "diagnostics[0].location is not an object",
  ],
  "a path that is a number": [
    location({ path: 5 }),
    "diagnostics[0].location.path is neither a string nor an object",
  ],
  "a start whose line is a string": [
    location({ path: "a.js", start: { line: "2", column: 3 } }),
    "diagnostics[0].location.start is not a line and a column",
  ],
  "a path object whose file is a number": [
    location({ path: { file: 7 }, span: [0, 1] }),
    "diagnostics[0].location.path.file is not a string",
  ],
  "a source code that is a number": [
    location({ path: { file: "a.js" }, span: [0, 1], sourceCode: 5 }),
    "diagnostics[0].location.sourceCode is not a string",
  ],
};

for (const [what, [document, message]] of Object.entries(malformed)) {
  test(`a report with ${what} is output that cannot be read, and the reader says which check failed`, (t) => {
    const input = lintTree(t, biomeFiles);

    assert.throws(
      () => biomeReport(input, Buffer.from(document)).findings,
      (err: unknown) =>
        err instanceof UnreadableOutput &&
        err.message.includes(message) &&
        err.summary ===
          "its JSON report does not have the shape Biome documents",
    );
  });

  test(`a Run whose Biome printed a report with ${what} is a tool problem and no Finding`, async (t) => {
    const { input } = biomeRun(
      t,
      cr({ exitCode: 1, stdout: Buffer.from(document) }),
    );

    const res = await lint(input);

    assert.deepEqual(
      [res.status, res.reasonCode, res.findings ?? []],
      [StatusToolError, "tool_output_unreadable", []],
    );
  });
}

// --- diagnostics that Biome did not print (spec 18, finding L1) ---
//
// Biome's JSON report counts the diagnostics it left out in
// summary.diagnosticsNotPrinted, in both shapes. A run of Biome 2.0.0, 2.1.2
// and 2.6.4 over a project with 30 errors printed all 30 whatever
// --max-diagnostics said, with the count at 0; a report that holds fewer than
// Biome found must still never read as complete.

/** diagnosticsOf is `count` errors in Source code, in the shape of `shape`. */
function diagnosticsOf(shape: "2.1" | "2.6", count: number): unknown[] {
  return Array.from({ length: count }, (_, i) =>
    shape === "2.6"
      ? {
          severity: "error",
          message: "This is an unexpected use of the debugger statement.",
          category: "lint/suspicious/noDebugger",
          location: {
            path: "src/index.js",
            start: { line: i + 1, column: 3 },
            end: { line: i + 1, column: 12 },
          },
          advices: [],
        }
      : {
          category: "lint/suspicious/noDebugger",
          severity: "error",
          description: "This is an unexpected use of the debugger statement.",
          message: [],
          advices: { advices: [] },
          location: {
            path: { file: "src/index.js" },
            span: [i, i + 1],
            sourceCode: "debugger;\n".repeat(count),
          },
        },
  );
}

/** reportOf is a Biome report with those diagnostics and `summary`. */
function reportOf(
  shape: "2.1" | "2.6",
  count: number,
  summary: Record<string, unknown>,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      summary,
      diagnostics: diagnosticsOf(shape, count),
      command: "lint",
    }),
  );
}

for (const shape of ["2.1", "2.6"] as const) {
  test(`a report of Biome ${shape} that left diagnostics out is partial with findings_cut and the count, and keeps what it printed`, async (t) => {
    const { input } = biomeRun(
      t,
      cr({
        exitCode: 1,
        stdout: reportOf(shape, 20, { errors: 30, diagnosticsNotPrinted: 10 }),
      }),
    );

    const res = await lint(input);

    assert.deepEqual(
      [res.status, res.reasonCode],
      [StatusPartial, "findings_cut"],
    );
    assert.ok((res.reason ?? "").includes("10"), res.reason ?? "");
    assert.equal(res.findings?.length, 20, "the printed diagnostics are kept");
    assert.equal(res.findings.filter((f) => f.gate).length, 20);
    assert.equal(res.limitations?.length, 1);
    const l = res.limitations[0];
    assert.equal(l?.reason_code, "findings_cut");
    assert.equal(l.check_id, "lint.existing");
    assert.ok(l.message.includes("10"), l.message);
    assert.ok(l.message.includes("Biome"), l.message);
  });
}

for (const [what, summary] of Object.entries({
  "a count of 0": { errors: 20, diagnosticsNotPrinted: 0 },
  "no count in the summary": { errors: 20 },
  "a count that is null": { errors: 20, diagnosticsNotPrinted: null },
  "no summary": undefined,
})) {
  test(`a report of Biome with ${what} is complete`, async (t) => {
    const { input } = biomeRun(
      t,
      cr({
        exitCode: 1,
        stdout: Buffer.from(
          JSON.stringify({
            ...(summary === undefined ? {} : { summary }),
            diagnostics: diagnosticsOf("2.6", 20),
          }),
        ),
      }),
    );

    const res = await lint(input);

    assert.equal(res.status, StatusCompleted, res.reason ?? "");
    assert.equal(res.reasonCode, undefined);
    assert.equal(res.findings?.length, 20);
    assert.deepEqual(res.limitations ?? [], []);
  });
}

for (const file of ["2.1.2-report.json", "2.6.4-report.json"]) {
  test(`the recorded report ${file} says that nothing was left out and the Check is complete`, async (t) => {
    const { input } = biomeRun(t, cr({ exitCode: 1, stdout: recorded(file) }));

    const res = await lint(input);

    assert.equal(res.status, StatusCompleted);
    assert.deepEqual(res.limitations ?? [], []);
  });
}

for (const [what, count] of Object.entries({
  "a text": "10",
  "a negative number": -1,
  "a fraction": 1.5,
})) {
  test(`a count of diagnostics not printed that is ${what} is no report Biome documents`, async (t) => {
    const { input } = biomeRun(
      t,
      cr({
        exitCode: 1,
        stdout: reportOf("2.6", 2, { diagnosticsNotPrinted: count }),
      }),
    );

    const res = await lint(input);

    assert.deepEqual(
      [res.status, res.reasonCode, res.findings ?? []],
      [StatusToolError, "tool_output_unreadable", []],
    );
  });
}

test("diagnostics that Biome left out in the run without VCS are counted too", async (t) => {
  const input = lintTree(t, biomeFiles);
  withFakeLinters(t, (cmd) => {
    if (isVersionQuery(cmd)) {
      return ok("2.6.4\n");
    }
    if (cmd.includes("--vcs-enabled=false")) {
      return cr({
        exitCode: 1,
        stdout: reportOf("2.6", 20, { diagnosticsNotPrinted: 7 }),
      });
    }
    return cr({
      exitCode: 1,
      stderr: recorded("2.6.4-stderr-missing-ignore-file.txt"),
    });
  });

  const res = await lint(input);

  assert.deepEqual(
    [res.status, res.reasonCode],
    [StatusPartial, "findings_cut"],
  );
  assert.ok((res.reason ?? "").includes("7"), res.reason ?? "");
  assert.deepEqual(res.limitations?.map((l) => l.reason_code).toSorted(), [
    "biome_vcs_disabled",
    "findings_cut",
  ]);
});
