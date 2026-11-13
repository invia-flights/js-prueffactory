// Seam A with the stand-in docker: a Suite is marked as one that may need a
// compose Service the Run did not start only when there is evidence that the
// project uses the Service's name as a host (spec honest-test-results, ticket
// 15, findings T6 and G2). A value that only equals the name under another
// variable, and a folder with that name in a stack trace, are none. The
// project is clean-mocha with one failing test and a compose file of the
// test's own: `db` is a Service the Run starts, the other service is one the
// Run does not start (it has a build section).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { eventsFilePath } from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { type Full, writeFiles } from "./suites.testutil.ts";

const existing = "tests.existing";
const testFile = "/work/test/add.test.js";

/** eventsOf is the events of a Suite with one test that fails with the error. */
function eventsOf(message: string, stack: string): string {
  return [
    {
      ev: "found",
      file: testFile,
      title: "adds",
      fullTitle: "adds",
      suitePath: [],
    },
    {
      ev: "result",
      outcome: "failed",
      duration: 1,
      err: { name: "Error", message, stack },
      file: testFile,
      title: "adds",
      fullTitle: "adds",
      suitePath: [],
    },
    { ev: "end" },
  ]
    .map((e) => JSON.stringify(e) + "\n")
    .join("");
}

/** scenarioOf fails the Suite's one test with the error, the runner's exit code is 1. */
function scenarioOf(message: string, stack: string): Scenario {
  return {
    containers: [
      {
        match: { cmd: "cat /work/node_modules/mocha/package.json" },
        stdout: '{"version":"11.7.0"}',
      },
      { match: { cmd: "mocha.js --reporter" }, exit: 1 },
      {
        match: { name: "events-c-0002" },
        files: { [eventsFilePath]: eventsOf(message, stack) },
      },
    ],
  };
}

const db = "  db:\n    image: postgres:17-alpine\n";

function compose(name: string): string {
  return `services:\n${db}  ${name}:\n    build: .\n`;
}

interface Shape {
  /** files are written into the project. */
  files?: Record<string, string>;
  /** message and stack are the error of the failing test. */
  message?: string;
  stack?: string;
}

/**
 * run writes the files and a compose file with the service `name` the Run
 * does not start into clean-mocha, and runs tests.existing with a test that
 * fails with the error.
 */
async function run(
  t: TestContext,
  name: string,
  shape: Shape,
): Promise<{ r: StandInRun; s: Full }> {
  const original = copyProject(t, "clean-mocha");
  writeFileSync(join(original, "docker-compose.yml"), compose(name));
  writeFiles(original, shape.files ?? {});
  const r = await standInRun(
    t,
    ["test", original, "--only", `package.install,${existing}`],
    scenarioOf(shape.message ?? "5 !== 6", shape.stack ?? "boom"),
  );
  assert.notEqual(r.reportDir, "", r.stderr);
  const s = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
  return { r, s };
}

function marks(s: Full): string[] {
  return s.limitations
    .filter((l) => l.reason_code === "service_not_started")
    .map((l) => l.message);
}

function assertGate(r: StandInRun, s: Full): void {
  const e = s.checks.find((c) => c.check_id === existing && c.selected);
  assert.ok(e, "no tests.existing execution");
  assert.equal(e.status, "completed", String(e.reason));
  assert.equal(e.reason_code, null);
  assert.equal(e.gate, 1);
  assert.deepEqual(marks(s), []);
  const f = s.findings.find((x) => x.rule_id === "test-failed");
  assert.ok(f, JSON.stringify(s.findings.map((x) => x.rule_id)));
  assert.equal(f.gate, true);
  assert.equal(f.confidence, "confirmed");
  assert.equal(r.code, 1, r.stderr);
}

function assertMarked(r: StandInRun, s: Full, service: string): void {
  const e = s.checks.find((c) => c.check_id === existing && c.selected);
  assert.ok(e, "no tests.existing execution");
  assert.equal(e.status, "partial", String(e.reason));
  assert.equal(e.reason_code, "service_not_started");
  const found = marks(s);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.ok(
    found[0]?.includes(`compose Service ${service},`),
    found[0] ?? "no mark",
  );
  const f = s.findings.find((x) => x.rule_id === "test-failed");
  assert.equal(f?.gate, false);
  assert.equal(r.code, 2, r.stderr);
}

test("an env value that only equals the Service name under a user variable keeps the Gates", async (t) => {
  const { r, s } = await run(t, "app", {
    files: { ".env": "POSTGRES_USER=app\n" },
  });

  assertGate(r, s);
});

test("NODE_ENV=test next to a Service named test keeps the Gates", async (t) => {
  const { r, s } = await run(t, "test", {
    files: { ".env": "NODE_ENV=test\n" },
  });

  assertGate(r, s);
});

test("a folder named like the Service in a stack trace keeps the Gates", async (t) => {
  const { r, s } = await run(t, "app", {
    message: "connect ECONNREFUSED 127.0.0.1:5432",
    stack:
      "Error: connect ECONNREFUSED 127.0.0.1:5432\n    at Context.<anonymous> (/work/app/test/add.test.js:4:10)",
  });

  assertGate(r, s);
});

test("a REDIS_HOST value that names the Service marks the Suite", async (t) => {
  const { r, s } = await run(t, "cache", {
    files: { ".env": "REDIS_HOST=cache\n" },
  });

  assertMarked(r, s, "cache");
});

for (const code of ["ENOTFOUND", "EAI_AGAIN"]) {
  test(`getaddrinfo ${code} with the Service as the looked-up host marks the Suite`, async (t) => {
    const { r, s } = await run(t, "search", {
      message: `getaddrinfo ${code} search`,
    });

    assertMarked(r, s, "search");
  });
}

for (const code of ["ECONNREFUSED", "EHOSTUNREACH", "ETIMEDOUT"]) {
  test(`${code} with the Service as the address marks the Suite`, async (t) => {
    const { r, s } = await run(t, "search", {
      message: `connect ${code} search:9200`,
    });

    assertMarked(r, s, "search");
  });
}

test("a connection error for another host leaves the Gate", async (t) => {
  const { r, s } = await run(t, "search", {
    message: "connect ECONNREFUSED db:5432",
  });

  assertGate(r, s);
});
