// What a CI log shows (spec 21, finding E16): the real program as a child
// process with the stand-in docker, on a project with a secret-looking value in
// a `.env.production`. A tool prints that value in its error output; the
// value is on neither stream of the program, it is `[REDACTED]` in the Report,
// and a progress line carries no tail of tool output. Every value is invented.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import { copyProject } from "../../internal/cli/realrun.testutil.ts";
import { standInEnv } from "../../internal/cli/standin_run.testutil.ts";
import { standInDocker } from "../../internal/testkit/docker.testutil.ts";
import { assertNoTrustedTextRepair } from "../../internal/testkit/trusted_text.testutil.ts";
import {
  startProgram,
  type ProgramResult,
} from "../../internal/testkit/process.testutil.ts";

// The password of redaction-sources/.env.production.
const secret = "sk_prod_e1a4b7c3";

// A Run under load takes up to ten times as long as on an idle machine.
const limitMs = 900_000;

interface Failed {
  r: ProgramResult;
  reportDir: string;
}

// The toolset install fails and its error output holds the secret.
async function runWithFailingToolset(t: TestContext): Promise<Failed> {
  const original = copyProject(t, "redaction-sources");
  const docker = standInDocker(t, {
    containers: [
      { match: { name: "toolset-probe" }, exit: 1 },
      {
        match: { name: "toolset-install" },
        exit: 1,
        stderr: `npm error 401 Unauthorized, token ${secret} was refused\n`,
      },
    ],
  });
  const program = startProgram(t, {
    args: ["test", original, "--only", "lint.correctness,security.secrets"],
    env: standInEnv(t, docker, tempDir(t)),
    timeoutMs: limitMs,
  });
  const r = await program.result;
  assert.equal(r.timedOut, false, r.stderr);
  return { r, reportDir: r.stdout.trim() };
}

test("a secret that a tool prints in its error output is on neither stream of the program and is redacted in the Report", async (t) => {
  const { r, reportDir } = await runWithFailingToolset(t);

  assert.equal(r.code, 2, r.stderr);
  assert.ok(!r.stderr.includes(secret), r.stderr);
  assert.ok(!r.stdout.includes(secret), r.stdout);
  // The Report holds the details, with the value replaced.
  const report = readFileSync(join(reportDir, "report.json"), "utf8");
  assertNoTrustedTextRepair(JSON.parse(report), r.stderr);
  assert.ok(!report.includes(secret));
  const lint = (
    JSON.parse(report) as {
      checks: { check_id: string; reason: string | null }[];
    }
  ).checks.find((c) => c.check_id === "lint.correctness");
  assert.match(lint?.reason ?? "", /token \[REDACTED\] was refused/);
});

test("a free-text warning with a value the Run knows is printed with [REDACTED]", async (t) => {
  const original = copyProject(t, "redaction-sources");
  // The daemon cannot list the toolset volumes of other versions, the second
  // time the Run asks (the first time is before the Run knows any secret), and
  // says why with the secret.
  const docker = standInDocker(t, {
    calls: [
      { match: "volume ls *=toolset", slow: true, delayMs: 1, times: 1 },
      {
        match: "volume ls *=toolset",
        exit: 1,
        stderr: `Error response from daemon: volume of ${secret} is busy\n`,
      },
    ],
  });
  const program = startProgram(t, {
    args: ["test", original, "--only", "lint.correctness,security.secrets"],
    env: standInEnv(t, docker, tempDir(t)),
    timeoutMs: limitMs,
  });
  const r = await program.result;

  assert.equal(r.timedOut, false, r.stderr);
  assert.ok(!r.stderr.includes(secret), r.stderr);
  assert.ok(!r.stdout.includes(secret), r.stdout);
  assert.match(
    r.stderr,
    / warning: cannot list toolset volumes: .*volume of \[REDACTED\] is busy/,
  );
});

test("a progress line holds the Check ID, the Context, the status, the reason code and the duration, and no tail of tool output", async (t) => {
  const { r } = await runWithFailingToolset(t);

  assert.equal(r.code, 2, r.stderr);
  assert.ok(!r.stderr.includes("401 Unauthorized"), r.stderr);
  assert.ok(!r.stderr.includes("npm error"), r.stderr);
  const lines = r.stderr.split("\n");
  const finished = lines.filter((l) =>
    l.includes(" finished lint.correctness in "),
  );
  assert.equal(finished.length, 1, r.stderr);
  assert.match(
    finished[0] ?? "",
    /^\S+ finished lint\.correctness in \S+: infrastructure_error, toolset_unavailable, 0 finding\(s\), [\d.]+(ms|s|m\d+s)$/,
  );
  // The failed toolset is one line with the reason code, not the tool's text.
  assert.ok(
    lines.some((l) =>
      l.endsWith(" toolset preparation failed: toolset_unavailable"),
    ),
    r.stderr,
  );
  // The line that ends the Run is unchanged: the report folder.
  assert.ok(
    lines.some((l) => l.endsWith(` report written to ${r.stdout.trim()}`)),
    r.stderr,
  );
});
