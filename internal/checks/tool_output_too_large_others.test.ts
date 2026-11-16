// Spec "Survive hostile input", ticket 17: the Checks that read container
// output with a harness of their own. Each is handed a container result whose
// parsed stream is flagged as cut (the Docker wrapper keeps 32 MiB), and the
// test says what the user sees. tool_output_too_large.test.ts has the table
// of the Checks that run through the shared harness.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { StatusCompleted } from "../resultset/types.ts";
import type { ContainerResult } from "../docker/driver.ts";
import { impl, packageContext, tree } from "./checks.testutil.ts";
import { useDriftDocker } from "./schema_drift.ts";
import { Shared } from "./shared.ts";
import { parseTestEvents } from "./test_events.ts";
import { recordSuiteRun, runtimeWarningsID } from "./runtime_warnings.ts";
import { Input, type Result } from "./input.ts";
import {
  lint,
  lintTree,
  cr,
  isVersionQuery,
  ok,
  withFakeLinters,
} from "./lint_existing.testutil.ts";
import {
  endOfSuite,
  finishedSuite,
  foundAdd,
  lines,
  passedAdd,
  stubSuite,
  stubSuites,
  suiteInput,
  twoSuiteInput,
} from "./test_report.testutil.ts";
import { stubDocker } from "./unreadable_output.testutil.ts";
import {
  type CoverageRun,
  testsCoverageID,
  useCoverageHooks,
} from "./tests_coverage.ts";
import { runCheck } from "./tests_flaky.testutil.ts";

const fixed = "the tool printed more than 32 MiB";

// --- lint.existing: the linters of the project ---

const eslint9 = '{"devDependencies":{"eslint":"^9"}}';

test("lint.existing: an ESLint report that was cut ends the Check tool_error with tool_output_too_large", async (t) => {
  const input = lintTree(t, {
    "package.json": eslint9,
    "eslint.config.js": "module.exports = [];\n",
  });
  withFakeLinters(t, (cmd) =>
    isVersionQuery(cmd)
      ? ok("9.39.0\n")
      : cr({ stdout: Buffer.from("[]"), stdoutTruncated: true }),
  );

  const res = await lint(input);

  assert.deepEqual(
    [res.status, res.reasonCode],
    ["tool_error", "tool_output_too_large"],
    res.reason ?? "",
  );
  assert.ok((res.reason ?? "").includes(fixed), res.reason ?? "");
  assert.deepEqual(res.findings ?? [], []);
});

test("lint.existing: an ESLint report that was whole is read as before", async (t) => {
  const input = lintTree(t, {
    "package.json": eslint9,
    "eslint.config.js": "module.exports = [];\n",
  });
  withFakeLinters(t, (cmd) =>
    isVersionQuery(cmd) ? ok("9.39.0\n") : cr({ stdout: Buffer.from("[]") }),
  );

  const res = await lint(input);

  assert.equal(res.status, StatusCompleted, res.reason ?? "");
});

test("lint.existing: a Biome report that was cut ends the Check tool_error with tool_output_too_large", async (t) => {
  const input = lintTree(t, {
    "package.json": '{"devDependencies":{"@biomejs/biome":"^2"}}',
    "biome.json": "{}",
  });
  withFakeLinters(t, (cmd) =>
    isVersionQuery(cmd)
      ? ok("2.0.0\n")
      : cr({
          exitCode: 1,
          stdout: Buffer.from('{"diagnostics":[]}'),
          stdoutTruncated: true,
        }),
  );

  const res = await lint(input);

  assert.deepEqual(
    [res.status, res.reasonCode],
    ["tool_error", "tool_output_too_large"],
    res.reason ?? "",
  );
  assert.ok((res.reason ?? "").includes(fixed), res.reason ?? "");
});

// --- tests.coverage: c8's files are read from the volume with cat ---

const measured: CoverageRun = {
  unavailable: "",
  unavailableCode: "",
  summary: null,
  perFile: null,
};
const runTestsCoverage = (input: Input): Promise<Result> =>
  runCheck(testsCoverageID, input);

for (const [file, cutName] of [
  ["coverage-summary.json", "summary"],
  ["coverage-final.json", "per-file"],
] as const) {
  test(`tests.coverage: the ${cutName} file of c8 that was cut ends the Check tool_error with tool_output_too_large and measures nothing`, async (t) => {
    const input = twoSuiteInput(t);
    stubSuites(t, () => ({
      status: StatusCompleted,
      coverage: { ...measured },
    }));
    t.after(
      useCoverageHooks({
        createVolume: () => Promise.resolve("coverage-volume"),
      }),
    );
    input.toolsetVolume = "toolset";
    input.docker = stubDocker((spec) => {
      const cmd = spec.cmd ?? [];
      if (cmd[0] === "cat") {
        const name = (cmd[1] ?? "").split("/").pop();
        return name === file
          ? { stdout: "{", stdoutTruncated: true }
          : { stdout: "{}" };
      }
      return {};
    });

    const res = await runTestsCoverage(input);

    assert.deepEqual(
      [res.status, res.reasonCode],
      ["tool_error", "tool_output_too_large"],
      res.reason ?? "",
    );
    assert.ok((res.reason ?? "").includes(fixed), res.reason ?? "");
    assert.ok((res.reason ?? "").includes(file), res.reason ?? "");
    for (const m of res.metrics ?? []) {
      assert.equal(m.value, null, m.name);
    }
  });
}

// --- runtime.warnings: the warnings are read from the stderr of the test run ---

const deprecation =
  "(node:7) [DEP0005] DeprecationWarning: Buffer() is deprecated due to security and usability issues.\n";

function warningsRun(
  t: TestContext,
  stderrTruncated: boolean,
): { input: Input } {
  const input = suiteInput(t, { "test/a.test.js": "x" });
  input.shared = new Shared();
  const run = finishedSuite(
    input,
    parseTestEvents(lines(foundAdd, passedAdd, endOfSuite)),
    deprecation,
    false,
  );
  assert.ok(run.suite);
  run.suite.stderrTruncated = stderrTruncated;
  stubSuite(t, run);
  return { input };
}

test("runtime.warnings: a stderr of the test run that was cut ends the Check tool_error with tool_output_too_large", async (t) => {
  const { input } = warningsRun(t, true);

  const res = await runCheck(runtimeWarningsID, input);

  assert.deepEqual(
    [res.status, res.reasonCode],
    ["tool_error", "tool_output_too_large"],
    res.reason ?? "",
  );
  assert.ok((res.reason ?? "").includes(fixed), res.reason ?? "");
  assert.deepEqual(res.findings ?? [], [], "nothing is read from a cut stderr");
  assert.ok(
    (res.artifacts ?? []).some((a) => a.path.endsWith(".stderr.txt")),
    "the start of the stderr is kept",
  );
});

test("runtime.warnings: a stderr that was whole is read as before", async (t) => {
  const { input } = warningsRun(t, false);

  const res = await runCheck(runtimeWarningsID, input);

  assert.equal(res.status, StatusCompleted, res.reason ?? "");
  assert.equal(res.findings?.length, 1);
});

test("a suite record made from a container result carries the flag of the stderr", (t) => {
  const input = suiteInput(t, { "test/a.test.js": "x" });
  const events = parseTestEvents(lines(foundAdd, passedAdd, endOfSuite));
  const result = (stderrTruncated: boolean): Result => {
    const res: Result = { status: StatusCompleted };
    recordSuiteRun(input, res, events, {
      ...cr({ stderr: Buffer.from("x") }),
      stderrTruncated,
    });
    return res;
  };
  assert.equal(result(true).suite?.stderrTruncated, true);
  assert.equal(result(false).suite?.stderrTruncated, false);
});

// --- schema.drift: the two documents of its helper ---

for (const step of ["manifest", "compare"] as const) {
  test(`schema.drift: the ${step} document of the helper that was cut ends the Check tool_error with tool_output_too_large`, async (t) => {
    const proj = tree(t, {
      "package.json": '{"name":"demo","scripts":{"codegen":"node a.js"}}',
      "schemas/a.json": '{"a":1}',
    });
    const input = new Input({
      project: proj,
      context: packageContext(proj, "."),
      snapshotDir: proj.root,
      originalPath: "/original",
      snapshotVolume: "jspf-run-snapshot",
      workVolume: "jspf-run-work",
      network: "jspf-run-net",
    });
    const answer = (stdout: string, cut: boolean): ContainerResult => ({
      ...cr({ stdout: Buffer.from(stdout) }),
      stdoutTruncated: cut,
    });
    t.after(
      useDriftDocker({
        createVolume: (_s, _i, suffix) => Promise.resolve("jspf-run-" + suffix),
        runContainer: (_s, _i, spec) => {
          const cmd = spec.cmd ?? [];
          if (cmd[1] === "/jspf/schema-drift.js") {
            return Promise.resolve(
              cmd[2] === "manifest"
                ? answer('{"files":{}}', step === "manifest")
                : answer('{"changed":[],"created":[]}', step === "compare"),
            );
          }
          return Promise.resolve(cr());
        },
      }),
    );

    const res = await impl("schema.drift").run(
      new AbortController().signal,
      input,
    );

    assert.deepEqual(
      [res.status, res.reasonCode],
      ["tool_error", "tool_output_too_large"],
      res.reason ?? "",
    );
    assert.ok((res.reason ?? "").includes(fixed), res.reason ?? "");
    assert.ok(
      (res.artifacts ?? []).some((a) => a.path.includes(`/${step}.stdout`)),
      `the start of the ${step} output is kept`,
    );
  });
}
