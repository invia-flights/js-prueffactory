import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// reasonOf is the reason text of a Check's execution in the Report.
function reasonOf(r: StandInRun, checkID: string): string {
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { checks: { check_id: string; reason: string | null }[] };
  return doc.checks.find((c) => c.check_id === checkID)?.reason ?? "";
}

// Seam A with the stand-in docker of the test kit: a whole Run without a
// Docker daemon. typed-js-handlers has no dependencies and no test runner, so
// the default scenario, "every tool runs and finds nothing", is a clean Run.

test("a whole benchmark Run against the default scenario ends clean, writes the Report and leaves nothing", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const started = Date.now();

  const r = await standInRun(t, ["benchmark", original]);

  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(join(r.reportDir, "report.json")));
  assert.ok(existsSync(join(r.reportDir, "report.md")));
  assert.deepEqual(check(r.reportDir), []);
  assert.equal(r.report.run.exit_code, 0);
  assert.equal(r.report.run.status, "completed");
  assert.equal(r.report.benchmark.status, "computed");
  assert.deepEqual(
    r.report.checks
      .filter((c) => c.selected && c.applicability === "applicable")
      .filter((c) => c.status !== "completed")
      .map((c) => c.check_id),
    [],
  );

  // The calls are the Run's: it made containers and started them.
  const made = r.docker.created();
  assert.ok(made.containers.length > 10, "the Run made few containers");
  assert.deepEqual(made.networks.length, 1);
  assert.ok(r.docker.lines().some((l) => l.startsWith("start --attach ")));
  // Everything the Run made is gone, apart from the shared cache volumes, and
  // the Snapshot copy on the host went too.
  r.docker.assertNothingLeft();
  assert.deepEqual(r.docker.removed().networks, made.networks);
  assert.deepEqual(r.docker.removed().containers, made.containers);
  assert.deepEqual(readdirSync(r.tmp), [], "the Snapshot copy is left");
  // Alone on an idle machine the Run takes about 4 s. The limit is three
  // times that, because `npm test` runs thousands of tests next to this one;
  // it catches a Run that waits for something, not a slow machine.
  assert.ok(Date.now() - started < 30_000, "a whole Run takes under 30 s");
});

test("a tool that exits with an error code and a text on stderr gives the Check a tool failure with that text", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original], {
    containers: [
      {
        match: { image: "gitleaks", cmd: "dir /snapshot" },
        exit: 3,
        stderr: "gitleaks: cannot read /snapshot: stand-in failure\n",
      },
    ],
  });

  const secrets = r.report.checks.find(
    (c) => c.check_id === "security.secrets",
  );
  assert.equal(secrets?.status, "tool_error");
  assert.equal(secrets.reason_code, "tool_failed");
  assert.match(
    reasonOf(r, "security.secrets"),
    /gitleaks exited with 3: gitleaks: cannot read \/snapshot: stand-in failure/,
  );
  // A tool that fails is no Gate, and the other Checks went on.
  assert.equal(r.code, 2);
  assert.equal(
    r.report.checks.find((c) => c.check_id === "syntax.parse")?.status,
    "completed",
  );
  r.docker.assertNothingLeft();
});

test("a container that the daemon killed for memory gives the out-of-memory reason", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original], {
    containers: [
      {
        match: { cmd: "/jspf/syntax-parse.js" },
        exit: 137,
        oomKilled: true,
        stderr: "Killed\n",
      },
    ],
  });

  const c = r.report.checks.find((e) => e.check_id === "syntax.parse");
  assert.equal(c?.status, "tool_error");
  assert.match(reasonOf(r, "syntax.parse"), /ran out of memory/);
  assert.equal(r.code, 2);
});

test("a Run that makes a call the scenario does not cover fails the test that drove it", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  // With no fallback, a container that no answer names is an uncovered call.
  const r = await standInRun(t, ["test", original], { fallback: null });

  const unexpected = r.docker.unexpected();
  assert.ok(unexpected.length > 0, "the Run made no uncovered call");
  assert.equal(unexpected[0]?.[0], "create");
  // The check that runs when the test ends names the call.
  assert.throws(() => {
    r.docker.assertCovered();
  }, /docker create --name jspf-/);
  // The test took the calls on purpose, so its own cleanup passes.
  r.docker.takeUnexpected();
});
