import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import { type Scenario } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  assertCleanedUp,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker of the test kit: every way the Preparation
// phase can fail, each with one failing answer in the scenario. The tests say
// what a user sees: the exit code, the lines on stderr, whether a Report
// exists, what happens to the Checks and what the Run leaves behind.
//
// Every test runs a few Checks of typed-js-handlers (`--only`): the Checks
// that need the failing part sit next to one that completes.

const projectFolder = join(
  import.meta.dirname,
  "..",
  "..",
  "testdata",
  "projects",
);

function run(
  t: TestContext,
  scenario: Scenario,
  only: string,
  limits: Partial<Limits> = {},
): Promise<StandInRun> {
  const original = copyProject(t, "typed-js-handlers");
  return standInRun(t, ["test", original, "--only", only], scenario, {
    limits,
  });
}

function checkOf(r: StandInRun, id: string): StandInRun["report"]["checks"][0] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

interface RawReport {
  checks: { check_id: string; reason: string | null }[];
  summary: { network_isolation: string };
}

function rawReport(r: StandInRun): RawReport {
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as RawReport;
}

// reasonOf is the reason text of a Check's execution in the Report.
function reasonOf(r: StandInRun, checkID: string): string {
  return rawReport(r).checks.find((c) => c.check_id === checkID)?.reason ?? "";
}

function isolationOf(r: StandInRun): string {
  return rawReport(r).summary.network_isolation;
}

// A Preparation that fails for the whole Run (the Working copy, the copy of the
// Snapshot, an image pull) does not end the Run: every Check that needs a
// container ends as infrastructure_error with the reason code
// docker_setup_failed and the failure's text, a Check that needs no container
// completes, the Report is written and the exit code is 2. Nothing that the
// Run made stays behind.
function assertPreparationFailed(
  r: StandInRun,
  containerChecks: string[],
  text: RegExp,
): void {
  assert.equal(r.code, 2, r.stderr);
  assert.ok(existsSync(join(r.reportDir, "report.json")), "no Report");
  assert.equal(r.report.run.status, "incomplete");
  for (const id of containerChecks) {
    const c = checkOf(r, id);
    assert.equal(c.status, "infrastructure_error", id);
    assert.equal(c.reason_code, "docker_setup_failed", id);
    assert.match(reasonOf(r, id), text, id);
  }
  assert.equal(checkOf(r, "package.manifest").status, "completed");
  // One line on stderr per Check that lost its result, with the reason code
  // and not the text of the failure (spec 21, finding E16): the Report holds
  // the text.
  const lines = r.stderr
    .split("\n")
    .filter((l) => l.includes(" preparation failed for "));
  assert.equal(lines.length, containerChecks.length, r.stderr);
  for (const id of containerChecks) {
    assert.ok(
      lines.some((l) =>
        l.endsWith(
          ` preparation failed for ${id} in ${checkOf(r, id).context_id}: infrastructure_error, docker_setup_failed`,
        ),
      ),
      `${id}: ${r.stderr}`,
    );
  }
  assert.doesNotMatch(r.stderr, text);
  assertCleanedUp(r);
}

const containerChecks = ["security.secrets", "package.install"];
const preparation = "package.manifest,package.install,security.secrets";

test("a Working copy that cannot be made gives every container Check an infrastructure error and writes the Report", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        {
          match: { name: "workcopy" },
          exit: 1,
          stderr: "cp: write error: No space left on device\n",
        },
      ],
    },
    preparation,
  );

  assertPreparationFailed(
    r,
    containerChecks,
    /cannot create the Working copy: cp exited with 1: cp: write error: No space left on device/,
  );
  // The Run did not get as far as its network or the toolset.
  assert.deepEqual(r.docker.created().networks, []);
});

test("a Snapshot that cannot be copied into its container gives every container Check an infrastructure error and writes the Report", async (t) => {
  const r = await run(
    t,
    {
      calls: [
        {
          match: "cp - *-loader1:/volume",
          exit: 1,
          stderr: "Error response from daemon: copy refused\n",
        },
      ],
    },
    preparation,
  );

  assertPreparationFailed(
    r,
    containerChecks,
    /cannot stream the Snapshot into Docker: .*copy refused/,
  );
  // The loader container of the failed copy is gone, like the volume.
  assert.ok(r.docker.created().containers.some((c) => c.endsWith("-loader1")));
  assert.deepEqual(r.docker.created().networks, []);
});

test("when no image can be pulled every container Check gets an infrastructure error and the Report is written", async (t) => {
  // One image that cannot be pulled costs only its own Checks (image_pull.test.ts);
  // the Preparation fails as a whole only when none could be pulled.
  const r = await run(
    t,
    {
      calls: [
        { match: "image inspect *", exit: 1 },
        {
          match: "pull --quiet *",
          exit: 1,
          stderr: "Error response from daemon: pull access denied\n",
        },
      ],
    },
    preparation,
    { pullRetryFirstMs: 20, pullRetrySecondMs: 20 },
  );

  assertPreparationFailed(
    r,
    containerChecks,
    /cannot pull ghcr\.io\/gitleaks\/gitleaks@sha256:[0-9a-f]{64}: .*pull access denied/,
  );
  // Nothing was made before the pull failed.
  assert.deepEqual(r.docker.created().volumes, []);
  assert.deepEqual(r.docker.created().networks, []);
});

test("a toolset volume that cannot be filled costs the Checks that need it their result, and the others complete", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        // The volume is not complete, and the install fails.
        { match: { name: "toolset-probe" }, exit: 1 },
        {
          match: { name: "toolset-install" },
          exit: 1,
          stderr: "npm error network timeout\n",
        },
      ],
    },
    "lint.correctness,security.secrets",
  );

  assert.equal(r.code, 2, r.stderr);
  // The line names the reason code; the text of npm is in the Report only.
  assert.match(r.stderr, / toolset preparation failed: toolset_unavailable\n/);
  assert.doesNotMatch(r.stderr, /network timeout/);
  const lint = checkOf(r, "lint.correctness");
  assert.equal(lint.status, "infrastructure_error");
  assert.equal(lint.reason_code, "toolset_unavailable");
  assert.match(
    reasonOf(r, "lint.correctness"),
    /the toolset volume with .* could not be prepared: installing the tools failed \(exit 1\): npm error network timeout/,
  );
  // gitleaks needs no toolset volume.
  assert.equal(checkOf(r, "security.secrets").status, "completed");
  assertCleanedUp(r);
});

test("an isolation probe whose image cannot be pulled leaves the isolation not probed and the Run goes on", async (t) => {
  const r = await run(
    t,
    {
      calls: [
        { match: "image inspect *alpine*", exit: 1 },
        { match: "pull --quiet *alpine*", exit: 1, stderr: "offline\n" },
      ],
    },
    "syntax.parse,security.secrets",
  );

  assert.equal(r.code, 0, r.stderr);
  assert.match(
    r.stderr,
    /warning: the network isolation probe could not start: cannot pull .*alpine.*: .*offline/,
  );
  assert.equal(isolationOf(r), "not_probed");
  assert.equal(checkOf(r, "syntax.parse").status, "completed");
  assertCleanedUp(r);
});

test("an isolation probe container that cannot be made leaves the isolation not probed and the Run goes on", async (t) => {
  const r = await run(
    t,
    {
      calls: [
        {
          match: "create *-isolation-probe *",
          exit: 1,
          stderr: "Error response from daemon: no such device\n",
        },
      ],
    },
    "syntax.parse,security.secrets",
  );

  assert.equal(r.code, 0, r.stderr);
  assert.match(
    r.stderr,
    /warning: the network isolation probe could not run: .*no such device/,
  );
  assert.equal(isolationOf(r), "not_probed");
  assert.equal(checkOf(r, "syntax.parse").status, "completed");
  assertCleanedUp(r);
});

for (const answer of [
  { what: "a probe whose own nc is broken", exit: 0, stdout: "PROBE_BROKEN\n" },
  { what: "a probe that exits with an error", exit: 1, stdout: "BLOCKED\n" },
  { what: "a probe without any answer", exit: 0, stdout: "" },
]) {
  test(`${answer.what} leaves the isolation not probed and no Limitation, and the Run goes on`, async (t) => {
    const r = await run(
      t,
      {
        containers: [
          {
            match: { name: "isolation-probe" },
            exit: answer.exit,
            stdout: answer.stdout,
          },
        ],
      },
      "syntax.parse,security.secrets",
    );

    assert.equal(r.code, 0, r.stderr);
    assert.match(
      r.stderr,
      /warning: the network isolation probe gave no answer, so isolation is not confirmed/,
    );
    assert.equal(isolationOf(r), "not_probed");
    assert.deepEqual(r.report.limitations, []);
    assert.equal(checkOf(r, "syntax.parse").status, "completed");
  });
}

test("an isolation probe that reaches the internet adds the Limitation network_not_isolated and a warning", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        { match: { name: "isolation-probe" }, stdout: "CONNECTED\n" },
      ],
    },
    "syntax.parse,security.secrets",
  );

  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /warning: network isolation is NOT in effect/);
  assert.equal(isolationOf(r), "not_isolated");
  assert.deepEqual(
    r.report.limitations.map((l) => l.reason_code),
    ["network_not_isolated"],
  );
  assert.equal(checkOf(r, "syntax.parse").status, "completed");
});

test("an isolation probe that is blocked confirms the isolation: the line on stderr, no warning, no Limitation", async (t) => {
  const r = await run(
    t,
    {
      containers: [{ match: { name: "isolation-probe" }, stdout: "BLOCKED\n" }],
    },
    "syntax.parse,security.secrets",
  );

  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /network isolation confirmed: an outbound/);
  assert.doesNotMatch(r.stderr, /isolation is NOT in effect|gave no answer/);
  assert.equal(isolationOf(r), "confirmed");
  assert.deepEqual(r.report.limitations, []);
});

// A probe that prints both words, or CONNECTED with a failing exit code, is
// not one clear answer: neither the confirmed nor the not-isolated branch may
// take it.
for (const answer of [
  { what: "BLOCKED and CONNECTED", exit: 0, stdout: "BLOCKED\nCONNECTED\n" },
  { what: "CONNECTED and BLOCKED", exit: 0, stdout: "CONNECTED\nBLOCKED\n" },
  { what: "CONNECTED with an error exit", exit: 1, stdout: "CONNECTED\n" },
]) {
  test(`a probe that prints ${answer.what} leaves the isolation not probed and no Limitation`, async (t) => {
    const r = await run(
      t,
      {
        containers: [
          {
            match: { name: "isolation-probe" },
            exit: answer.exit,
            stdout: answer.stdout,
          },
        ],
      },
      "syntax.parse,security.secrets",
    );

    assert.equal(r.code, 0, r.stderr);
    assert.equal(isolationOf(r), "not_probed");
    assert.deepEqual(r.report.limitations, []);
    assert.match(r.stderr, /the network isolation probe gave no answer/);
    assert.doesNotMatch(
      r.stderr,
      /isolation confirmed|isolation is NOT in effect/,
    );
  });
}

// The advisory database. Only security.dependencies uses it.
const dependencies = "security.dependencies,security.secrets";

test("an advisory database that cannot be refreshed while an older copy exists keeps the Run going with the Limitation advisory_database_stale", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        // The volume holds a database from long ago.
        {
          match: { name: "advisorydb-probe" },
          stdout: "2020-01-02T03:04:05Z\n",
        },
        {
          match: { name: "advisorydb-download" },
          exit: 2,
          stderr: "osv-scanner: dial tcp: lookup api.osv.dev: no such host\n",
        },
      ],
    },
    dependencies,
  );

  assert.equal(r.code, 0, r.stderr);
  assert.match(
    r.stderr,
    /warning: the advisory database could not be refreshed, using the one of 2020-01-02T03:04:05Z/,
  );
  assert.equal(checkOf(r, "security.dependencies").status, "completed");
  const stale = r.report.limitations.filter(
    (l) => l.reason_code === "advisory_database_stale",
  );
  assert.equal(stale.length, 1, JSON.stringify(r.report.limitations));
  assert.equal(stale[0]?.path, "package.json");
  assert.equal(checkOf(r, "security.secrets").status, "completed");
  assertCleanedUp(r);
});

test("an advisory database that cannot be loaded at all gives security.dependencies its reason code and the other Checks complete", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        {
          match: { name: "advisorydb-download" },
          exit: 2,
          stderr: "osv-scanner: dial tcp: lookup api.osv.dev: no such host\n",
        },
      ],
    },
    dependencies,
  );

  assert.equal(r.code, 2, r.stderr);
  assert.match(
    r.stderr,
    / advisory database preparation failed: advisory_database_unavailable\n/,
  );
  assert.doesNotMatch(r.stderr, /no such host/);
  const deps = checkOf(r, "security.dependencies");
  assert.equal(deps.status, "infrastructure_error");
  assert.equal(deps.reason_code, "advisory_database_unavailable");
  assert.match(
    reasonOf(r, "security.dependencies"),
    /the advisory database could not be downloaded/,
  );
  assert.ok(
    !r.report.limitations.some(
      (l) => l.reason_code === "advisory_database_stale",
    ),
  );
  assert.equal(checkOf(r, "security.secrets").status, "completed");
  assertCleanedUp(r);
});

test("Kubernetes schemas that cannot be loaded give repository.kubernetes its reason code and the other Checks complete", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  cpSync(
    join(projectFolder, "ci-files", "k8s", "deployment.yaml"),
    join(original, "deployment.yaml"),
  );

  const r = await standInRun(
    t,
    ["test", original, "--only", "repository.kubernetes,security.secrets"],
    {
      containers: [
        // The volume has no valid schemas, and the fetch fails.
        { match: { name: "k8s-schemas-probe" }, exit: 1 },
        {
          match: { name: "k8s-schemas-fetch" },
          exit: 1,
          stderr: "wget: bad address 'raw.githubusercontent.com'\n",
        },
      ],
    },
  );

  assert.equal(r.code, 2, r.stderr);
  assert.match(
    r.stderr,
    / Kubernetes schema preparation failed: kubernetes_schemas_unavailable\n/,
  );
  assert.doesNotMatch(r.stderr, /bad address/);
  const k8s = checkOf(r, "repository.kubernetes");
  assert.equal(k8s.status, "infrastructure_error");
  assert.equal(k8s.reason_code, "kubernetes_schemas_unavailable");
  assert.match(
    reasonOf(r, "repository.kubernetes"),
    /the Kubernetes schemas could not be prepared: the Kubernetes schema download failed/,
  );
  assert.equal(checkOf(r, "security.secrets").status, "completed");
  assertCleanedUp(r);
});
