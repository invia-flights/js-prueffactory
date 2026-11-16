// Seam A with the stand-in docker: a secret at the edge of a cut is gone
// (spec 21, ticket 07; findings S5 and E3). The project's .env names a value,
// and the stand-in prints that value across the point where a Check cuts the
// text of a tool. Whatever the Check keeps of the text, no half of the value
// is in any file of the report folder.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { eventsFilePath } from "./event_file.testutil.ts";
import {
  across,
  acrossFromStart,
  assertNoFragment,
  project,
  reportOf,
  secret,
} from "./redact_before_cut.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { oneExecution } from "./suites.testutil.ts";

const manifestAnswer = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

function eventLines(...events: Record<string, unknown>[]): string {
  return events.map((e) => JSON.stringify(e) + "\n").join("");
}

const testFile = "/work/test/add.test.js";

function failingTest(title: string, message: string): string {
  const named = { file: testFile, title, fullTitle: title, suitePath: [] };
  return eventLines(
    { ev: "found", ...named },
    {
      ev: "result",
      outcome: "failed",
      duration: 1,
      err: { name: "Error", message, stack: "Error: " + message },
      ...named,
    },
    { ev: "end" },
  );
}

function passingTest(title: string): string {
  const named = { file: testFile, title, fullTitle: title, suitePath: [] };
  return eventLines(
    { ev: "found", ...named },
    { ev: "result", outcome: "passed", duration: 1, err: null, ...named },
    { ev: "end" },
  );
}

function suiteWith(answer: {
  stdout?: string;
  stderr?: string;
  exit?: number;
  events?: string;
}): Scenario {
  return {
    containers: [
      manifestAnswer,
      {
        match: { cmd: "mocha.js --reporter" },
        stdout: answer.stdout ?? "",
        stderr: answer.stderr ?? "",
        exit: answer.exit ?? 0,
      },
      ...(answer.events === undefined
        ? []
        : [
            {
              match: { name: "events-c-0002" },
              files: { [eventsFilePath]: answer.events },
            },
          ]),
    ],
  };
}

test("tests.existing: a secret across the cut of the output of a test run that did not start is gone from the Evidence and the message", async (t) => {
  const original = project(t, "clean-mocha");
  // The run stops before it reports a test. The Evidence keeps the last
  // 6000 bytes of the output and the message the first error line, cut at 300.
  const stderr = acrossFromStart(
    "Error: cannot load the test files: ",
    300,
  ).concat("\n", across("more output ", 6000));

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,tests.existing"],
    suiteWith({ stderr, exit: 1 }),
  );

  const s = reportOf(r);
  assert.ok(
    s.findings.some((f) => f.check_id === "tests.existing" && f.gate),
    JSON.stringify(s.findings),
  );
  assertNoFragment(r);
});

test("tests.existing: a secret across the cut of a failing test's title and message is gone", async (t) => {
  const original = project(t, "clean-mocha");
  const title = acrossFromStart("adds numbers: ", 200);
  const message = acrossFromStart("expected a token but got ", 400);

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,tests.existing"],
    suiteWith({ exit: 1, events: failingTest(title, message) }),
  );

  const s = reportOf(r);
  const f = s.findings.find((x) => x.rule_id === "test-failed");
  assert.ok(f, JSON.stringify(s.findings));
  assert.match(f.title, /^Test fails: `adds numbers: /);
  assertNoFragment(r);
});

test("tests.existing: a secret across the cut of a test file's output is gone from the Evidence", async (t) => {
  const original = project(t, "clean-mocha");
  const events = eventLines({
    ev: "file_fail",
    file: testFile,
    text: across("Error: boom ", 6000),
  });

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,tests.existing"],
    suiteWith({ exit: 1, events }),
  );

  assertNoFragment(r);
});

test("package.install: a secret across the cut of the output of a failing npm --version is gone from the reason", async (t) => {
  const original = project(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install"],
    {
      containers: [
        {
          match: { cmd: "npm --version" },
          exit: 127,
          stderr: across("npm: not found ", 400),
        },
      ],
    },
  );

  const e = oneExecution(reportOf(r), "package.install");
  assert.equal(e.reason_code, "npm_missing");
  assert.match(e.reason ?? "", /^`npm --version` exited with 127/);
  assertNoFragment(r);
});

test("package.install: a secret in the error lines of a failing npm ci is gone from the reason and the Gate Finding", async (t) => {
  const original = project(t, "clean-mocha");
  const out = [
    "npm error code ETARGET",
    "npm error notarget No matching version found for mocha@^10.8.2 at " +
      `https://ci:${secret}@registry.example.test/mocha`,
  ].join("\n");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install"],
    {
      containers: [{ match: { cmd: "npm ci" }, exit: 1, stderr: out }],
    },
  );

  assertNoFragment(r);
});

test("syntax.parse: a secret across the cut of the stderr of a helper that failed is gone from the reason", async (t) => {
  const original = project(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", "syntax.parse"], {
    containers: [
      {
        match: { cmd: "/jspf/syntax-parse.js" },
        exit: 1,
        stderr: across("helper crashed: ", 400),
      },
    ],
  });

  const e = oneExecution(reportOf(r), "syntax.parse");
  assert.equal(e.reason_code, "helper_failed");
  assertNoFragment(r);
});

test("runtime.warnings: a secret across the cut of a Node warning is gone from the title and the message", async (t) => {
  const original = project(t, "clean-mocha");
  const warning = `(node:7) [DEP0040] DeprecationWarning: ${acrossFromStart("", 140)}`;
  const stderr = [
    warning,
    `(node:7) [DEP0041] DeprecationWarning: ${acrossFromStart("", 400)}`,
  ].join("\n");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,runtime.warnings"],
    suiteWith({ stderr, events: passingTest("adds") }),
  );

  const s = reportOf(r);
  assert.ok(
    s.findings.some((f) => f.check_id === "runtime.warnings"),
    JSON.stringify(s.findings),
  );
  assertNoFragment(r);
});

test("runtime.warnings: a secret in the code of a Node warning is gone from the title and the message", async (t) => {
  const original = project(t, "clean-mocha");
  const stderr = `(node:7) [${secret}] DeprecationWarning: something odd\n`;

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,runtime.warnings"],
    suiteWith({ stderr, events: passingTest("adds") }),
  );

  const s = reportOf(r);
  const f = s.findings.find((x) => x.check_id === "runtime.warnings");
  assert.ok(f, JSON.stringify(s.findings) + r.stderr);
  assert.ok(f.title.includes("[REDACTED]"), f.title);
  assert.ok(!f.title.includes("Zq8vK3"), f.title);
  assert.ok(!f.message.includes("Zq8vK3"), f.message);
  assertNoFragment(r);
});

test("runtime.unhandled-rejections: a secret across the cut of the output of a strict run that stopped is gone from the Evidence", async (t) => {
  const original = project(t, "clean-mocha");
  const named = {
    file: testFile,
    title: "adds",
    fullTitle: "adds",
    suitePath: [],
  };
  // The strict run found the test and stopped: no result, no end event.
  const stopped = eventLines({ ev: "found", ...named });

  const r = await standInRun(
    t,
    [
      "test",
      original,
      "--only",
      "package.install,runtime.unhandled-rejections",
    ],
    {
      containers: [
        manifestAnswer,
        {
          match: { name: "tests-c-0002-run2" },
          stderr: across("Error: crash ", 6000),
          exit: 1,
        },
        {
          match: { name: "events-c-0002-run2" },
          files: { [eventsFilePath]: stopped },
        },
        {
          match: { name: "events-c-0002" },
          files: { [eventsFilePath]: passingTest("adds") },
        },
      ],
    },
  );

  const s = reportOf(r);
  assert.ok(
    s.findings.some((f) => f.rule_id === "unhandled-rejection-crash"),
    JSON.stringify(s.findings.map((f) => f.rule_id)) + r.stderr,
  );
  assertNoFragment(r);
});

test("a Service that exits with a long log is shown without a half of the secret", async (t) => {
  const original = project(t, "node-test-service");

  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    {
      containers: [
        {
          match: { name: "svc-c-0002-redis" },
          exit: 1,
          stderr: across("FATAL: bad password ", 400),
        },
      ],
    },
    { limits: { serviceReadyMs: 10_000, servicePollMs: 20 } },
  );

  assertNoFragment(r);
});
