// Seam A with the stand-in docker: the secret scan and every registration of
// a value finish before another Check writes text (spec 21, ticket 09;
// findings S5 and E3). A value that only the secret scan knows, and one that
// only the project's .npmrc holds, are across the point where a Check cuts the
// output of a Suite: no half of either is in any file of the report folder.
// The record of the stand-in shows the order: the container of the scan ended
// before the container of any other Check was created.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { type Full, oneExecution } from "./suites.testutil.ts";

// The values are invented. The prefix is the one this repository uses for fake
// keys, and the rest is put together so that no scanner reads it as a key.
const scanned = "sk_prod_" + "Zq8vK3mXw9TnB2pL7dRf";
const npmrcToken = "sk_prod_" + "Hn4cW6yJt2LpQ9sVb5Ae";

// filler is n characters of plain words that end in a full stop.
function filler(n: number): string {
  return n <= 0 ? "" : "ab ".repeat(Math.ceil(n / 3)).slice(0, n - 1) + ".";
}

/**
 * across is a text in which the secret begins about halfway before the point
 * that lies `fromEnd` bytes before the end of the text. A cut that keeps the
 * last `fromEnd` bytes starts in the middle of the secret.
 */
function across(secret: string, head: string, fromEnd: number): string {
  const half = Math.floor(secret.length / 2);
  return head + secret + filler(fromEnd - (secret.length - half));
}

function filesOf(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name));
}

/** assertNoFragment fails when any run of six bytes of the secret is in a file of the report folder. */
function assertNoFragment(r: StandInRun, secret: string): void {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  const width = 6;
  const parts: string[] = [];
  for (let i = 0; i + width <= secret.length; i++) {
    parts.push(secret.slice(i, i + width));
  }
  for (const file of filesOf(r.reportDir)) {
    const text = readFileSync(file, "latin1");
    for (const part of parts) {
      assert.ok(
        !text.includes(part),
        `${file} holds "${part}" of the secret:\n${text.slice(Math.max(0, text.indexOf(part) - 80), text.indexOf(part) + 80)}`,
      );
    }
  }
}

interface Redaction {
  applied: boolean;
  reason: string | null;
  unread_values: number;
}

function redactionOf(r: StandInRun): Redaction {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { report_completeness: { redaction: Redaction } };
  return raw.report_completeness.redaction;
}

function reportOf(r: StandInRun): Full {
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

// The file that holds the value the scan finds. The value is on line 2.
const leakedFile = "src/leaked.js";
const leakedPrefix = 'const token = "';

function projectWithLeak(t: TestContext): string {
  const dir = copyProject(t, "clean-mocha");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, leakedFile),
    `// made up\n${leakedPrefix}${scanned}";\n`,
  );
  return dir;
}

/** gitleaksReport is what gitleaks prints with --redact for the value in leakedFile. */
function gitleaksReport(): string {
  // Columns count bytes from 1; every line after the first is one column
  // further right, and the end column is the last character of the value.
  const start = leakedPrefix.length + 2;
  return JSON.stringify([
    {
      RuleID: "generic-api-key",
      Description: "Uncovered generic-api-key.",
      StartLine: 2,
      EndLine: 2,
      StartColumn: start,
      EndColumn: start + scanned.length - 1,
      Match: "REDACTED",
      Secret: "REDACTED",
      File: "/snapshot/" + leakedFile,
    },
  ]);
}

// The scan is the slowest container of the Run, so a Check that started beside
// it would be done before the scan answered.
const scanAnswer = {
  match: { name: "secrets" },
  delayMs: 1500,
  exit: 2,
  stdout: gitleaksReport(),
};

const manifestAnswer = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

/** failingRun is a Suite that does not start and prints the secret across the cut of its tail. */
function failingRun(secret: string, scan: boolean): Scenario {
  return {
    containers: [
      ...(scan ? [scanAnswer] : []),
      manifestAnswer,
      {
        match: { cmd: "mocha.js --reporter" },
        stderr: across(secret, "Error: cannot load the test files: ", 6000),
        exit: 1,
      },
    ],
  };
}

const selection = ["--only", "package.install,tests.existing"];
const withTheScan = [
  "--only",
  "security.secrets,package.install,tests.existing",
];

test("a value that only the secret scan found is in no file of the report folder when a Suite prints it across the cut", async (t) => {
  const original = projectWithLeak(t);

  const r = await standInRun(
    t,
    [
      "test",
      original,
      "--only",
      "security.secrets,package.install,tests.existing",
    ],
    failingRun(scanned, true),
  );

  const s = reportOf(r);
  assert.ok(
    s.findings.some((f) => f.check_id === "security.secrets"),
    JSON.stringify(s.findings.map((f) => f.check_id)) + r.stderr,
  );
  assert.ok(
    s.findings.some((f) => f.check_id === "tests.existing" && f.gate),
    JSON.stringify(s.findings.map((f) => f.check_id)),
  );
  assertNoFragment(r, scanned);
});

test("a token of the project's .npmrc is in no file of the report folder when a Suite prints it across the cut", async (t) => {
  const original = copyProject(t, "clean-mocha");
  writeFileSync(
    join(original, ".npmrc"),
    `//registry.example.test/:_authToken=${npmrcToken}\n`,
  );

  const r = await standInRun(
    t,
    ["test", original, ...selection],
    failingRun(npmrcToken, false),
  );

  const s = reportOf(r);
  assert.ok(
    s.findings.some((f) => f.check_id === "tests.existing" && f.gate),
    JSON.stringify(s.findings.map((f) => f.check_id)),
  );
  assertNoFragment(r, npmrcToken);
});

/**
 * containerEvents is the record of the stand-in reduced to the containers: the
 * name without the Run's prefix, with "create:" when the Run created it and
 * "rm:" when it removed it. A container that the Run removed has ended.
 */
function containerEvents(r: StandInRun): string[] {
  const prefix = `jspf-${r.runID}-`;
  const out: string[] = [];
  for (const call of r.docker.calls()) {
    const kind =
      call[0] === "create" ? "create" : call[0] === "rm" ? "rm" : undefined;
    if (kind === undefined) {
      continue;
    }
    const name = call.find((a) => a.startsWith(prefix));
    if (name !== undefined) {
      out.push(`${kind}:${name.slice(prefix.length)}`);
    }
  }
  return out;
}

// What may be created before the scan ended: the containers that fill a
// volume (volume setup) and the two of the network isolation probe, which put
// no text of the project or of a tool into the Report.
const beforeTheScan = /^create:(loader\d+|isolation-control|isolation-probe)$/;

test("the container of the secret scan ended before the container of any other Check was created", async (t) => {
  const original = projectWithLeak(t);

  const r = await standInRun(
    t,
    ["test", original, ...selection],
    failingRun(scanned, true),
  );

  const events = containerEvents(r);
  const shown = events.join("\n");
  const scanEnded = events.indexOf("rm:secrets");
  assert.ok(events.includes("create:secrets"), shown);
  assert.ok(scanEnded > events.indexOf("create:secrets"), shown);
  assert.ok(
    events.slice(scanEnded).some((e) => e.startsWith("create:install-")),
    `the install did not run after the scan:\n${shown}`,
  );
  events.forEach((e, i) => {
    if (e.startsWith("create:") && i < scanEnded) {
      assert.ok(
        e === "create:secrets" || beforeTheScan.test(e),
        `${e} was created before the scan ended:\n${shown}`,
      );
    }
  });
});

test("a scan that exits with a tool failure leaves the other Checks running and the Report says that redaction is incomplete", async (t) => {
  const original = projectWithLeak(t);

  const r = await standInRun(t, ["test", original, ...withTheScan], {
    containers: [
      { match: { name: "secrets" }, exit: 1, stderr: "gitleaks: boom\n" },
      manifestAnswer,
      {
        match: { cmd: "mocha.js --reporter" },
        stderr: "Error: cannot load the test files\n",
        exit: 1,
      },
    ],
  });

  const s = reportOf(r);
  const scan = oneExecution(s, "security.secrets");
  assert.equal(scan.status, "tool_error");
  assert.equal(oneExecution(s, "package.install").status, "completed");
  assert.equal(oneExecution(s, "tests.existing").status, "completed");
  const redaction = redactionOf(r);
  assert.equal(redaction.applied, false);
  assert.match(
    redaction.reason ?? "",
    /^the secret scan did not complete \(tool_error\)/,
  );
});

test("a scan that runs into a shortened time limit leaves the other Checks running and the Report says that redaction is incomplete", async (t) => {
  const original = projectWithLeak(t);

  const r = await standInRun(
    t,
    ["test", original, ...withTheScan],
    {
      containers: [
        { match: { name: "secrets" }, hang: true },
        manifestAnswer,
        {
          match: { cmd: "mocha.js --reporter" },
          stderr: "Error: cannot load the test files\n",
          exit: 1,
        },
      ],
    },
    { limits: { checkMs: 1500 } },
  );

  const s = reportOf(r);
  assert.equal(oneExecution(s, "security.secrets").status, "timed_out");
  assert.equal(oneExecution(s, "package.install").status, "completed");
  assert.equal(oneExecution(s, "tests.existing").status, "completed");
  const redaction = redactionOf(r);
  assert.equal(redaction.applied, false);
  assert.match(
    redaction.reason ?? "",
    /^the secret scan did not complete \(timed_out\)/,
  );
});

test("security.secrets runs first when it is deselected", async (t) => {
  const original = projectWithLeak(t);

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,tests.existing"],
    failingRun(scanned, true),
  );

  const s = reportOf(r);
  const scan = s.checks.find((c) => c.check_id === "security.secrets");
  assert.equal(scan?.status, "not_started", "reported as not selected");
  assert.equal(redactionOf(r).applied, true);
  const events = containerEvents(r);
  const first = events.find(
    (e) => e.startsWith("create:") && !beforeTheScan.test(e),
  );
  assert.equal(first, "create:secrets", events.join("\n"));
  assertNoFragment(r, scanned);
});
