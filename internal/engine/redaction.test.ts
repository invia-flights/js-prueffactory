import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { lookup } from "../checks/catalog.ts";
import { SecretsCheckID } from "../checks/security_secrets.ts";
import { Project } from "../discovery/discovery.ts";
import { Logger } from "../progress/progress.ts";
import { EnvRule } from "../redact/redact.ts";
import {
  type ExecStatus,
  StatusCompleted,
  StatusInfrastructureError,
  StatusNotStarted,
  StatusToolError,
} from "../resultset/types.ts";
import {
  newArtifact,
  newExecution,
  newFinding,
  newLocation,
  newMetric,
  newService,
  newSet,
} from "../resultset/zero.ts";
import { InvalidReportError } from "../writer/writer.ts";
import {
  entry,
  fakeCheck,
  Lines,
  planned,
  runState,
} from "./engine.testutil.ts";
import { type ExecResult, execResult, newExec } from "./execution.ts";
import type { Config } from "./engine.ts";
import { ErrInterruptedBeforeTheRun } from "./source.ts";
import {
  collectEnvFileSecrets,
  collectServiceSecrets,
  envRuleLimitation,
  ErrInterruptedDuringRedaction,
  explainInvalid,
  redactionOutcome,
  valuesNotRedactedLimitation,
  redactSet,
  takeSecretScan,
} from "./redaction.ts";

// The engine's side of redaction (Go: redaction_test.go).

const testSecret = "ghp_9fK3mQx7TzLw2VbN8sYcR4dJhP6aEuG1oXiA"; // made up

function scanResult(prereq: boolean, status: ExecStatus): ExecResult {
  const p = planned({
    entry: entry(SecretsCheckID),
    check: fakeCheck({ status: StatusCompleted }),
    deselected: prereq,
    prerequisite: prereq,
  });
  const e = newExec(p);
  e.status = status;
  return execResult(p, e, {
    redact: [testSecret],
    findings: [newFinding({ id: "f1" })],
    metrics: [newMetric({ id: "m1" })],
  });
}

function withLog(t: TestContext, fields: Partial<Config> = {}) {
  const lines = new Lines();
  const r = runState(t, { log: new Logger(lines), ...fields });
  return { r, lines };
}

test("a deselected secret scan still feeds redaction but reports nothing", (t) => {
  // Go: TestADeselectedSecretScanStillFeedsRedactionButReportsNothing
  const { r } = withLog(t);
  const got = takeSecretScan(r, scanResult(true, StatusCompleted));
  assert.ok(!got.exec.selected);
  assert.equal(got.exec.status, StatusNotStarted);
  assert.deepEqual([got.findings, got.metrics], [[], []]);
  assert.equal(got.exec.reason_code, "deselected");
  assert.deepEqual(r.prerequisites, [SecretsCheckID]);
  assert.ok(!r.redactText("x " + testSecret).includes(testSecret));
});

test("a selected secret scan keeps its result", (t) => {
  // Go: TestASelectedSecretScanKeepsItsResult
  const { r } = withLog(t);
  const res = scanResult(false, StatusCompleted);
  assert.equal(takeSecretScan(r, res), res);
  assert.deepEqual(r.prerequisites, []);
});

test("other Checks are not touched by the secret hook", (t) => {
  // Go: TestOtherChecksAreNotTouchedByTheSecretHook
  const { r } = withLog(t);
  const p = planned({ check: fakeCheck({ status: StatusCompleted }) });
  const res = execResult(p, newExec(p), { redact: [testSecret] });
  assert.equal(takeSecretScan(r, res), res);
  assert.equal(r.redactor.len(), 0);
});

test("redaction outcome", () => {
  // Go: TestRedactionOutcome, TestAnIncompleteRedactionReasonNamesTheRule
  assert.deepEqual(
    redactionOutcome(
      { seen: true, status: StatusCompleted, reason: "", unread: 0 },
      "",
      3,
    ),
    {
      applied: true,
      count: 3,
      reason: null,
      unread_values: 0,
      env_names_left_readable: [],
    },
  );
  assert.deepEqual(
    redactionOutcome(
      { seen: true, status: StatusCompleted, reason: "", unread: 2 },
      "",
      3,
    ),
    {
      applied: true,
      count: 3,
      reason: null,
      unread_values: 2,
      env_names_left_readable: [],
    },
  );
  const failed = redactionOutcome(
    { seen: true, status: StatusToolError, reason: "", unread: 0 },
    "gitleaks exited with 1",
    1,
  );
  assert.ok(!failed.applied && failed.count === 1);
  assert.match(failed.reason ?? "", /tool_error.*gitleaks exited with 1/);
  const none = redactionOutcome(
    { seen: false, status: StatusNotStarted, reason: "", unread: 0 },
    "",
    0,
  );
  assert.ok(!none.applied);
  assert.match(none.reason ?? "", /look like secrets/);
});

test("a failed scan warns on stderr and leaves redaction not applied", async (t) => {
  // Go: TestAFailedScanWarnsOnStderrAndLeavesRedactionNotApplied
  const { r, lines } = withLog(t);
  const p = planned({
    entry: entry(SecretsCheckID),
    check: fakeCheck({ status: StatusCompleted }),
  });
  takeSecretScan(
    r,
    execResult(
      p,
      newExecution({
        status: StatusInfrastructureError,
        reason: "docker said " + testSecret,
      }),
      { redact: [testSecret] },
    ),
  );
  const set = newSet();
  await redactSet(r, set, new AbortController().signal);
  const red = set.report_completeness.redaction;
  assert.ok(!red.applied);
  assert.match(red.reason ?? "", /infrastructure_error/);
  assert.ok(!(red.reason ?? "").includes(testSecret));
  assert.ok(!lines.text.includes(testSecret));
  assert.match(lines.text, /warning: secret redaction is incomplete/);
});

function projectWithEnv(): Project {
  const p = new Project("/demo");
  p.dotEnv = new Map([
    ["GREETING", "hello"],
    ["DB_HOST", "db.internal.example"],
    ["DB_PASSWORD", "pw-for-tests"],
  ]);
  p.serviceEnvironments = [
    {
      service: "billing",
      env: new Map([
        ["POSTGRES_PASSWORD", "pw-for-tests"],
        ["POSTGRES_DB", "billing"],
        ["GREETING", "hello"],
      ]),
    },
  ];
  return p;
}

test("only env values that look like secrets are redacted", async (t) => {
  // Go: TestOnlyEnvValuesThatLookLikeSecretsAreRedacted
  const { r } = withLog(t);
  collectServiceSecrets(r, projectWithEnv());
  const set = newSet({
    services: [
      newService({
        family: "postgres",
        compose_service: "billing",
        reason: "billing db said hello with pw-for-tests",
      }),
    ],
    findings: [
      newFinding({
        title: "hello pw-for-tests",
        locations: [newLocation({ path: "src/hello/pw-for-tests.js" })],
      }),
    ],
  });
  await redactSet(r, set, new AbortController().signal);
  assert.equal(
    set.services[0]?.reason,
    "billing db said hello with [REDACTED]",
  );
  assert.equal(set.services[0].compose_service, "billing");
  assert.equal(set.findings[0]?.title, "hello [REDACTED]");
  assert.equal(set.findings[0].locations[0]?.path, "src/hello/pw-for-tests.js");
  assert.equal(
    r.redactText("raw log hello pw-for-tests"),
    "raw log hello [REDACTED]",
  );
});

test("the Report names the env rule and what it left readable", async (t) => {
  // Go: TestTheReportNamesTheEnvRuleAndWhatItLeftReadable
  const { r } = withLog(t);
  collectServiceSecrets(r, projectWithEnv());
  const set = newSet();
  await redactSet(r, set, new AbortController().signal);
  const got = set.limitations.filter(
    (l) => l.reason_code === "env_values_left_readable",
  );
  assert.equal(got.length, 1);
  const m = got[0]?.message ?? "";
  assert.ok(m.includes(EnvRule));
  for (const name of ["GREETING", "DB_HOST", "POSTGRES_DB"]) {
    assert.ok(m.includes(name), name);
  }
  for (const no of ["pw-for-tests", "DB_PASSWORD", "POSTGRES_PASSWORD"]) {
    assert.ok(!m.includes(no), no);
  }
});

test("a placeholder under a secret name stays readable and the Limitation says why", async (t) => {
  // Go: TestAPlaceholderUnderASecretNameStaysReadableAndTheLimitationSaysWhy
  const { r } = withLog(t);
  const proj = new Project("/demo");
  proj.dotEnv = new Map([
    ["SOME_SECRET_KEY", "empty"],
    ["STORE_TOKEN", testSecret],
  ]);
  collectServiceSecrets(r, proj);
  const set = newSet({
    findings: [
      newFinding({ title: "answers an empty list with " + testSecret }),
    ],
  });
  await redactSet(r, set, new AbortController().signal);
  assert.equal(set.findings[0]?.title, "answers an empty list with [REDACTED]");
  const message =
    set.limitations.find((l) => l.reason_code === "env_values_left_readable")
      ?.message ?? "";
  assert.ok(
    message.includes("placeholder") && message.includes("SOME_SECRET_KEY"),
  );
  assert.ok(!message.includes("STORE_TOKEN"));
});

test("no Limitation when the rule left nothing readable", async (t) => {
  // Go: TestNoLimitationWhenTheRuleLeftNothingReadable
  const { r } = withLog(t);
  const proj = new Project("/demo");
  proj.dotEnv = new Map([["DB_PASSWORD", "pw-for-tests"]]);
  collectServiceSecrets(r, proj);
  const set = newSet();
  await redactSet(r, set, new AbortController().signal);
  assert.deepEqual(set.limitations, []);
});

test("an invalid Report names the rules that rewrote its fields", async (t) => {
  // Go: TestAnInvalidReportNamesTheRulesThatRewroteItsFields
  const { r } = withLog(t);
  const proj = new Project("/demo");
  proj.dotEnv = new Map([["DB_PASSWORD", "pw-for-tests"]]);
  collectServiceSecrets(r, proj);
  takeSecretScan(r, scanResult(false, StatusCompleted));
  r.redactor.addFrom(".npmrc", "madeup-npm-token");
  const set = newSet({
    findings: [
      newFinding({
        title: "pw-for-tests",
        message: testSecret + " and madeup-npm-token",
      }),
    ],
  });
  await redactSet(r, set, new AbortController().signal);
  const err = new InvalidReportError(
    ["/findings/0/title: wrong", "/findings/0/message: wrong"],
    "/out/report.invalid.json",
  );
  explainInvalid(r, err);
  for (const want of [
    ".env env-secret-name (variable DB_PASSWORD)",
    "gitleaks",
    ".npmrc",
    "/findings/0/title",
    "/findings/0/message",
  ]) {
    assert.ok(err.message.includes(want), want);
  }
  for (const secret of ["pw-for-tests", testSecret, "madeup-npm-token"]) {
    assert.ok(!err.message.includes(secret));
  }
});

test("the secret scan's entry is in the Catalog", () => {
  assert.equal(lookup(SecretsCheckID)?.scope, "project");
});

test("the environment of a Service the Run does not start is redacted too", (t) => {
  const { r } = withLog(t);
  const proj = new Project("/demo");
  proj.serviceEnvironments = [
    { service: "worker", env: new Map([["WORKER_TOKEN", "sk_prod_7b13e9f2"]]) },
  ];
  collectServiceSecrets(r, proj);
  assert.equal(
    r.redactText("worker said sk_prod_7b13e9f2"),
    "worker said [REDACTED]",
  );
});

test("env files are redacted from the Snapshot and the Report counts the ones it did not read", async (t) => {
  const { r } = withLog(t);
  const dir = r.snap?.dir ?? "";
  writeFileSync(join(dir, ".env.production"), "DB_PASSWORD=sk_prod_e1a4b7c3\n");
  mkdirSync(join(dir, "packages/api"), { recursive: true });
  writeFileSync(join(dir, "packages/api/.env"), "API_TOKEN=sk_prod_2f8e4a76\n");
  writeFileSync(
    join(dir, "huge.env"),
    "HUGE_TOKEN=sk_prod_9c8d7e6f\n#" + "x".repeat(1024 * 1024),
  );

  await collectEnvFileSecrets(r, new AbortController().signal);
  const set = newSet();
  await redactSet(r, set, new AbortController().signal);

  assert.equal(
    r.redactText("a sk_prod_e1a4b7c3 b sk_prod_2f8e4a76 c sk_prod_9c8d7e6f"),
    "a [REDACTED] b [REDACTED] c sk_prod_9c8d7e6f",
  );
  const got = set.limitations.filter(
    (l) => l.reason_code === "env_files_not_read",
  );
  assert.equal(got.length, 1);
  assert.match(got[0]?.message ?? "", /^1 env file was not read/);
});

test("the Limitation of the env rule names the values the cap left readable", () => {
  const l = envRuleLimitation(["LAST_TOKEN"], 3);
  assert.match(l?.message ?? "", /LAST_TOKEN/);
  assert.match(l?.message ?? "", /3 secret-looking values were left readable/);
  assert.match(l?.message ?? "", /10000/);
});

// bigArtifacts are n artifacts of about 200 kB with the test secret at the end.
function bigArtifacts(n: number) {
  const text = Buffer.from("x".repeat(200_000) + testSecret);
  return Array.from({ length: n }, (_, i) =>
    newArtifact({ id: `a${String(i)}`, content: text }),
  );
}

test("an interrupt while the artifacts are redacted ends the step before the last artifact", async (t) => {
  // Spec 21 (finding S10): the step is not one stretch of work that nothing
  // can end. An interrupted redaction throws, so that no file is written.
  const { r } = withLog(t);
  r.redactor.addFrom("gitleaks (security.secrets)", testSecret);
  const set = newSet({ artifacts: bigArtifacts(40) });
  const ctl = new AbortController();
  const running = redactSet(r, set, ctl.signal);
  setImmediate(() => {
    ctl.abort();
  });
  await assert.rejects(running, (err) => err === ErrInterruptedDuringRedaction);
  assert.ok(
    !set.artifacts.at(-1)?.redacted,
    "the step ran to the end of the artifacts",
  );
});

test("a Run that was cancelled before redaction still redacts all of it, for the Report of the cancelled Run", async (t) => {
  const { r } = withLog(t);
  r.redactor.addFrom("gitleaks (security.secrets)", testSecret);
  const set = newSet({ artifacts: bigArtifacts(5) });
  const ctl = new AbortController();
  ctl.abort();
  await redactSet(r, set, ctl.signal);
  assert.ok(set.artifacts.every((a) => a.redacted));
});

test("the second interrupt ends the redaction of a cancelled Run", async (t) => {
  const hard = new AbortController();
  const { r } = withLog(t, { hardStop: hard.signal });
  r.redactor.addFrom("gitleaks (security.secrets)", testSecret);
  const set = newSet({ artifacts: bigArtifacts(40) });
  const ctl = new AbortController();
  ctl.abort();
  const running = redactSet(r, set, ctl.signal);
  setImmediate(() => {
    hard.abort();
  });
  await assert.rejects(running, (err) => err === ErrInterruptedDuringRedaction);
  assert.ok(!set.artifacts.at(-1)?.redacted);
});

// Spec 21, finding S9: what the tool leaves readable on purpose, it lists.

function limitation(set: ReturnType<typeof newSet>, code: string) {
  return set.limitations.filter((l) => l.reason_code === code);
}

test("values named as secrets that are too short are left readable and the Report counts them per source", async (t) => {
  const { r } = withLog(t);
  const proj = new Project("/demo");
  proj.dotEnv = new Map([
    ["DATABASE_URL", "postgres://app:pw1@db.example.test/app"],
  ]);
  collectServiceSecrets(r, proj);
  r.redactor.addAllFrom("gitleaks (security.secrets)", ["pw1", "ab"]);
  r.redactor.addFrom(".npmrc", "xyz", testSecret);
  const set = newSet({
    findings: [newFinding({ title: "login pw1 failed for " + testSecret })],
  });
  await redactSet(r, set, new AbortController().signal);
  assert.equal(set.findings[0]?.title, "login pw1 failed for [REDACTED]");
  const got = limitation(set, "short_secrets_left_readable");
  assert.equal(got.length, 1);
  const m = got[0]?.message ?? "";
  assert.match(
    m,
    /^4 values named as secrets are shorter than 4 bytes and were left readable, because replacing them would garble the Report\. /,
  );
  assert.match(m, /gitleaks \(security\.secrets\): 2/);
  assert.match(m, /\.npmrc: 1/);
  assert.match(m, /env files and Service environments: 1/);
  for (const value of ["pw1", "xyz", " ab", testSecret]) {
    assert.ok(!m.includes(value), value);
  }
});

test("no Limitation for short values when no source named one", async (t) => {
  const { r } = withLog(t);
  r.redactor.addFrom(".npmrc", testSecret);
  const set = newSet();
  await redactSet(r, set, new AbortController().signal);
  assert.deepEqual(limitation(set, "short_secrets_left_readable"), []);
});

test("report_completeness.redaction lists every variable name left readable, sorted, and the Limitation names ten", async (t) => {
  const { r } = withLog(t);
  const proj = new Project("/demo");
  const names = Array.from(
    { length: 15 },
    (_, i) => `PLAIN_${String(14 - i).padStart(2, "0")}`,
  );
  proj.dotEnv = new Map(names.map((n) => [n, "hello world"]));
  collectServiceSecrets(r, proj);
  const set = newSet();
  await redactSet(r, set, new AbortController().signal);
  assert.deepEqual(
    set.report_completeness.redaction.env_names_left_readable,
    [...names].sort(),
  );
  const m = limitation(set, "env_values_left_readable")[0]?.message ?? "";
  assert.ok(m.includes("PLAIN_09") && !m.includes("PLAIN_10"));
  assert.ok(m.includes("and 5 more"));
});

test("the list of names left readable is empty when the rule left none", async (t) => {
  const { r } = withLog(t);
  const set = newSet();
  await redactSet(r, set, new AbortController().signal);
  assert.deepEqual(
    set.report_completeness.redaction.env_names_left_readable,
    [],
  );
});

test("an interrupt during the walk of the env files ends the Run before it starts", async (t) => {
  const { r } = withLog(t);
  writeFileSync(join(r.snap?.dir ?? "", ".env"), "A_TOKEN=sk_prod_1d2e3f4a\n");
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    collectEnvFileSecrets(r, ac.signal),
    (err) => err === ErrInterruptedBeforeTheRun,
  );
});

test("values the tool could not read are one Limitation with their count", () => {
  assert.equal(valuesNotRedactedLimitation(0), null);
  const one = valuesNotRedactedLimitation(1);
  assert.ok(one);
  assert.equal(one.reason_code, "secret_values_not_redacted");
  assert.match(
    one.message,
    /^1 value that the secret scan flagged could not be read, so it is not redacted\./,
  );
  assert.match(
    valuesNotRedactedLimitation(3)?.message ?? "",
    /^3 values that the secret scan flagged could not be read, so they are not redacted\./,
  );
});
