import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { killed } from "./tool_failures.testutil.ts";

// Seam A with the stand-in docker, on the project redaction-sources (spec 21,
// finding S4): every credential of its .npmrc is a value the Redactor knows
// before the Suite's output is written, so a tool that prints one leaves it in
// no file of the report folder. Every planted value is invented.

// What the project's .npmrc plants, in the forms a tool might print.
const planted = [
  "sk_prod_4f9a7c21", // the password of registry=https://ci:...@npm.example.test/
  "sk_prod_61be0d52", // the password of a scoped registry
  "sk_prod_b7e30a94", // the user of a proxy URL that has no password
  "sk_prod_77aa31ce", // a token followed by "; ci token"
  "sk_prod_c9d4e205", // the password inside a base64 _auth
  "Y2ktYm90OnNrX3Byb2RfYzlkNGUyMDU=", // the base64 _auth as written
  "ci-bot:sk_prod_c9d4e205", // and decoded
];

// The reference is no value: it stays readable.
const reference = "${NPM_PASSWORD}";

// assertValuesInNoReportFile walks every file of the report folder.
function assertValuesInNoReportFile(dir: string, values: string[]): number {
  let files = 0;
  const walk = (p: string): void => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, e.name);
      if (e.isDirectory()) {
        walk(q);
        continue;
      }
      files++;
      const data = readFileSync(q, "latin1");
      for (const v of values) {
        assert.ok(
          !data.includes(v),
          `${relative(dir, q)} holds ${v.slice(0, 12)}...`,
        );
      }
    }
  };
  walk(dir);
  return files;
}

test("a credential of the project's .npmrc that a tool prints is in no file of the report folder", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const output =
    planted
      .map((v, i) => `npm http fetch GET 401 ${v} attempt ${String(i)}`)
      .join("\n") + `\nnpm warn config ${reference} is not set\n`;

  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    {
      containers: [
        {
          match: { name: "tests-c-0002" },
          ...killed,
          stdout: output,
          stderr: output,
        },
      ],
    },
  );

  assert.ok(r.reportDir, r.stderr);
  const files = assertValuesInNoReportFile(r.reportDir, planted);
  assert.ok(files >= 2, `only ${String(files)} file(s) in the report folder`);

  // The tool's text is there, with the values replaced and the reference intact.
  const logs = readdirSync(r.reportDir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith("test-output.log"))
    .map((f) => readFileSync(join(r.reportDir, f), "utf8"));
  assert.ok(logs.length > 0, "the Suite's output is not in the report folder");
  for (const log of logs) {
    assert.match(log, /npm http fetch GET 401 \[REDACTED\] attempt 0/);
    assert.ok(log.includes(reference), "the placeholder was redacted");
  }
  r.docker.assertNothingLeft();
});

// What the project's env files and compose file plant (spec 21, finding S8).
const plantedEnv = [
  "sk_prod_e1a4b7c3", // .env.production
  "sk_prod_5d02f9a8", // .env.production
  "sk_prod_93c6d1b0", // .env.local
  "sk_prod_2f8e4a76", // packages/api/.env, below the project root
  "sk_prod_a07b5c19", // deploy.env
];
const plantedCompose = [
  "sk_prod_c4e81d37", // the environment of the app service (it has a build section)
  "sk_prod_7b13e9f2", // the environment of a service the Run never starts
];
// Values of the same files that are no secrets and stay readable.
const readableEnv = ["verbose", "3000"];

// runWithOutput has the Suite print every value and returns the Run.
function runWithOutput(t: TestContext, project: string, values: string[]) {
  const output =
    values
      .map((v, i) => `connecting with ${v} attempt ${String(i)}`)
      .join("\n") + "\nLOG_LEVEL=verbose APP_PORT=3000\n";
  return standInRun(t, ["test", project, "--only", "tests.existing"], {
    containers: [
      {
        match: { name: "tests-c-0002" },
        ...killed,
        stdout: output,
        stderr: output,
      },
    ],
  });
}

function suiteLogs(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith("test-output.log"))
    .map((f) => readFileSync(join(dir, f), "utf8"));
}

test("a secret in .env.production, .env.local, a nested .env or a deploy.env is in no file of the report folder", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const r = await runWithOutput(t, original, plantedEnv);

  assert.ok(r.reportDir, r.stderr);
  assertValuesInNoReportFile(r.reportDir, plantedEnv);
  // A few files are all read: no cap was hit.
  assert.deepEqual(limitations(r, "env_files_not_read"), []);
  const logs = suiteLogs(r.reportDir);
  assert.ok(logs.length > 0, "the Suite's output is not in the report folder");
  for (const log of logs) {
    assert.match(log, /connecting with \[REDACTED\] attempt 0/);
    // Values that are no secrets stay readable.
    for (const word of readableEnv) {
      assert.ok(log.includes(word), `${word} was redacted`);
    }
  }
  r.docker.assertNothingLeft();
});

test("the environment of every compose service is redacted, also of one the Run does not start", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const r = await runWithOutput(t, original, plantedCompose);

  assert.ok(r.reportDir, r.stderr);
  assertValuesInNoReportFile(r.reportDir, plantedCompose);
  const logs = suiteLogs(r.reportDir);
  assert.ok(logs.length > 0, "the Suite's output is not in the report folder");
  for (const log of logs) {
    assert.match(log, /connecting with \[REDACTED\] attempt 0/);
    assert.match(log, /connecting with \[REDACTED\] attempt 1/);
  }
  r.docker.assertNothingLeft();
});

// Spec 19, finding G7: a root file that only starts with "compose" is no
// compose file for Discovery, but its environment sections were read for
// secrets before and still are.
test("the environment of a root file that only starts with compose is redacted although it is no compose file", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const secrets = ["sk_prod_b9d4c2e1", "sk_prod_6a3f8d05"];
  writeFileSync(
    join(original, "compose-notes.yml"),
    `services:\n  notes:\n    image: redis:7\n    environment:\n      NOTES_TOKEN: ${secrets[0] ?? ""}\n`,
  );
  writeFileSync(
    join(original, "composer.yaml"),
    `services:\n  composer:\n    environment:\n      - COMPOSER_TOKEN=${secrets[1] ?? ""}\n`,
  );
  const r = await runWithOutput(t, original, secrets);

  assert.ok(r.reportDir, r.stderr);
  assertValuesInNoReportFile(r.reportDir, secrets);
  for (const log of suiteLogs(r.reportDir)) {
    assert.match(log, /connecting with \[REDACTED\] attempt 0/);
    assert.match(log, /connecting with \[REDACTED\] attempt 1/);
  }
  // They are no Services, and no compose problem or unused file is reported.
  assert.deepEqual(
    r.report.limitations.filter((l) =>
      ["compose_file_unreadable", "compose_files_not_used"].includes(
        l.reason_code,
      ),
    ),
    [],
  );
  r.docker.assertNothingLeft();
});

// A later file that sets the same variable of the same service to another value
// takes nothing away: the project's real value stays redacted next to the
// decoy, whether the later file is a loose "compose" file, the override file or
// a file that only adds.
test("a second value for the same variable of the same service never replaces the real one in the registry", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const real = "sk_prod_7b13e9f2"; // WORKER_TOKEN of the worker service
  const others = ["sk_prod_d3c01a01", "sk_prod_d3c01a02", "sk_prod_d3c01a03"];
  const set = (token: string): string =>
    `services:\n  worker:\n    environment:\n      WORKER_TOKEN: ${token}\n`;
  writeFileSync(join(original, "compose-notes.yml"), set(others[0] ?? ""));
  writeFileSync(
    join(original, "docker-compose.override.yml"),
    set(others[1] ?? ""),
  );
  writeFileSync(join(original, "docker-compose.ci.yml"), set(others[2] ?? ""));
  const values = [real, ...others];
  const r = await runWithOutput(t, original, values);

  assert.ok(r.reportDir, r.stderr);
  assertValuesInNoReportFile(r.reportDir, values);
  for (const log of suiteLogs(r.reportDir)) {
    for (let i = 0; i < values.length; i++) {
      assert.ok(
        log.includes(`connecting with [REDACTED] attempt ${String(i)}`),
        `value ${String(i)} is readable in ${log}`,
      );
    }
  }
  r.docker.assertNothingLeft();
});

// withoutEnvFiles removes the env files of the copy so that a test controls
// how many there are.
function withoutEnvFiles(project: string): void {
  for (const f of [".env.production", ".env.local", "deploy.env"]) {
    rmSync(join(project, f));
  }
  rmSync(join(project, "packages/api/.env"));
}

function limitations(r: StandInRun, code: string) {
  return r.report.limitations.filter((l) => l.reason_code === code);
}

test("with 201 env files the Report says that one was not read", async (t) => {
  const original = copyProject(t, "redaction-sources");
  withoutEnvFiles(original);
  const values: string[] = [];
  for (let i = 0; i <= 200; i++) {
    const n = String(i).padStart(3, "0");
    const v = `sk_prod_${n}a1b2c3d4`;
    values.push(v);
    writeFileSync(join(original, `e${n}.env`), `SERVICE_TOKEN=${v}\n`);
  }
  const r = await runWithOutput(t, original, values);

  assert.ok(r.reportDir, r.stderr);
  const got = limitations(r, "env_files_not_read");
  assert.equal(got.length, 1);
  assert.match(got[0]?.message ?? "", /\b1 env file was not read\b/);
  // The first 200 files are read, the 201st in byte order is not.
  assertValuesInNoReportFile(r.reportDir, values.slice(0, 200));
  r.docker.assertNothingLeft();
});

test("an env file above 1 MiB is not read and counts in the same Limitation", async (t) => {
  const original = copyProject(t, "redaction-sources");
  withoutEnvFiles(original);
  const big = "sk_prod_b16f11e0";
  const small = "sk_prod_5a11e7c2";
  writeFileSync(
    join(original, "big.env"),
    `BIG_TOKEN=${big}\n#${"x".repeat(1024 * 1024)}\n`,
  );
  writeFileSync(join(original, "small.env"), `SMALL_TOKEN=${small}\n`);
  const r = await runWithOutput(t, original, [big, small]);

  assert.ok(r.reportDir, r.stderr);
  const got = limitations(r, "env_files_not_read");
  assert.equal(got.length, 1);
  assert.match(got[0]?.message ?? "", /\b1 env file was not read\b/);
  assertValuesInNoReportFile(r.reportDir, [small]);
  r.docker.assertNothingLeft();
});

test("an .npmrc above 16 MiB is read up to there and the Report says why a secret after the cut stays readable", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const first = "sk_prod_f1a5d0c3";
  const after = "sk_prod_a7e2b9d4";
  const mib = 1024 * 1024;
  writeFileSync(
    join(original, ".npmrc"),
    `//npm.example.test/:_authToken=${first}\n#${"x".repeat(16 * mib)}\n//npm.example.test/:_authToken=${after}\n`,
  );
  const r = await runWithOutput(t, original, [first, after]);

  assert.ok(r.reportDir, r.stderr);
  const got = limitations(r, "npmrc_not_fully_read");
  assert.equal(got.length, 1);
  assert.match(
    got[0]?.message ?? "",
    /\b1 \.npmrc file is larger than 16 MiB\b/,
  );
  assert.match(got[0]?.message ?? "", /only its first 16 MiB were read/);
  // The value in the first MiB is replaced; the one after the cut is not
  // known to the tool, so it is readable in the Suite's output.
  assertValuesInNoReportFile(r.reportDir, [first]);
  const logs = suiteLogs(r.reportDir);
  assert.ok(logs.some((log) => log.includes(after)));
  r.docker.assertNothingLeft();
});

test("an .npmrc of at most 16 MiB leaves no Limitation", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const r = await runWithOutput(t, original, ["sk_prod_4f9a7c21"]);

  assert.ok(r.reportDir, r.stderr);
  assert.deepEqual(limitations(r, "npmrc_not_fully_read"), []);
  r.docker.assertNothingLeft();
});
