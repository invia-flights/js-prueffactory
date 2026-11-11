import assert from "node:assert/strict";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: reason codes that no other test names, each
// reached by one answer or one failing call of the stand-in.

function checkOf(
  r: StandInRun,
  id: string,
): StandInRun["report"]["checks"][number] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

test("a container that the daemon cannot create is an infrastructure error with the reason code docker_error and the daemon's text", async (t) => {
  const original = copyProject(t, "repository-files");

  const r = await standInRun(
    t,
    ["test", original, "--only", "repository.dockerfile"],
    {
      calls: [
        {
          match: "create * jspf-*-hadolint-1 *",
          exit: 1,
          stderr: "Error response from daemon: no space left on device\n",
        },
      ],
    },
  );

  const c = checkOf(r, "repository.dockerfile");
  assert.equal(c.status, "infrastructure_error", r.stderr);
  assert.equal(c.reason_code, "docker_error");
  assert.match(reasonOf(r, "repository.dockerfile"), /no space left on device/);
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "repository.dockerfile"),
    [],
  );
});

test("the measures that the ESLint helper left out are a Limitation measures_cut and make quality.metrics partial", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.metrics"],
    {
      containers: [
        {
          match: { cmd: "/jspf/eslint-run.js" },
          stdout: JSON.stringify({
            version: "10.14.0",
            exit_code: 0,
            command: [],
            config: {},
            groups: {},
            results: [],
            dropped_messages: 0,
            measures: [],
            measures_dropped: 3,
            measures_unreadable: 0,
          }),
        },
      ],
    },
  );

  const c = checkOf(r, "quality.metrics");
  assert.equal(c.status, "partial", r.stderr);
  assert.equal(c.reason_code, "check_could_not_run_on_some_files");
  assert.equal(
    reasonOf(r, "quality.metrics"),
    "some functions are missing from this Check; see the Limitations",
  );
  const cut = r.report.limitations.filter(
    (l) => l.reason_code === "measures_cut",
  );
  assert.equal(cut.length, 1, JSON.stringify(r.report.limitations));
});
