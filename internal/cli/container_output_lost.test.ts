import assert from "node:assert/strict";
import { test } from "node:test";

import { findingsIn, parseReport } from "./parse.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: the connection to a running container is
// lost (a remote daemon, a TCP reset). The attach of `docker start --attach`
// ends with an error after half of the output, and the container goes on. The
// Check must not read half an output as the whole of it (spec "Clean end on
// every path", ticket 14, story 36).

// What ShellCheck printed before the connection ended: one comment.
const halfOutput = JSON.stringify({
  comments: [
    {
      file: "/snapshot/scripts/clean.sh",
      line: 3,
      column: 1,
      level: "style",
      code: 2086,
      message: "Double quote to prevent globbing and word splitting.",
    },
  ],
});

test("a connection lost to a running container ends the Check infrastructure_error with container_output_lost, with no Finding from the half output, the container removed and the other Checks as before", async (t) => {
  const original = copyProject(t, "repository-files");

  const r = await standInRun(
    t,
    ["test", original, "--only", "repository.shell,security.secrets"],
    {
      containers: [
        {
          match: { name: "shellcheck-bash-1" },
          stdout: halfOutput,
          // The container still runs when the attach ends, and exits 0 later.
          lostAttach: { stillRunning: 2 },
        },
        { match: { image: "shellcheck" }, stdout: '{"comments":[]}' },
      ],
    },
  );

  const s = parseReport(r);
  const shell = s.checks.find((c) => c.check_id === "repository.shell");
  assert.ok(shell, "no execution of repository.shell");
  assert.equal(shell.status, "infrastructure_error", r.stderr);
  assert.equal(shell.reason_code, "container_output_lost");
  assert.match(
    reasonOf(r, "repository.shell"),
    /connection to the container was lost.*output is incomplete/,
  );
  assert.deepEqual(findingsIn(s, "repository.shell"), []);
  // The other Check is not touched.
  const secrets = s.checks.find((c) => c.check_id === "security.secrets");
  assert.equal(secrets?.status, "completed");
  assert.equal(r.code, 2);
  // The container of the lost attach was removed like every other.
  assert.ok(
    r.docker.removed().containers.some((n) => n.endsWith("-shellcheck-bash-1")),
  );
  r.docker.assertNothingLeft();
});

test("an attach that ends after the container exited is read as before: the output is whole and its Findings stand", async (t) => {
  const original = copyProject(t, "repository-files");

  const r = await standInRun(
    t,
    ["test", original, "--only", "repository.shell"],
    {
      containers: [
        // ShellCheck exits 1 when it has comments; the attach ends with it.
        { match: { name: "shellcheck-bash-1" }, stdout: halfOutput, exit: 1 },
        { match: { image: "shellcheck" }, stdout: '{"comments":[]}' },
      ],
    },
  );

  const s = parseReport(r);
  const shell = s.checks.find((c) => c.check_id === "repository.shell");
  assert.equal(shell?.status, "completed", r.stderr);
  assert.equal(findingsIn(s, "repository.shell").length, 1);
  r.docker.assertNothingLeft();
});

test("a lost attach during tests.existing ends the Check infrastructure_error with container_output_lost and no Gate test-run-aborted", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,tests.existing"],
    {
      containers: [
        {
          match: { cmd: "cat /work/node_modules/mocha/package.json" },
          stdout: '{"version":"11.7.0"}',
        },
        {
          // The runner printed part of its output and the events of some tests.
          match: { cmd: "mocha.js --reporter" },
          stdout: "  1 passing\n",
          exit: 1,
          lostAttach: { stillRunning: 2 },
        },
      ],
    },
  );

  const s = parseReport(r);
  const suite = s.checks.find((c) => c.check_id === "tests.existing");
  assert.ok(suite, "no execution of tests.existing");
  assert.equal(suite.status, "infrastructure_error", r.stderr);
  assert.equal(suite.reason_code, "container_output_lost");
  assert.deepEqual(findingsIn(s, "tests.existing"), []);
  assert.equal(suite.gate, 0);
  assert.equal(r.code, 2);
  r.docker.assertNothingLeft();
});
