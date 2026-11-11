import assert from "node:assert/strict";
import { test } from "node:test";

import {
  StatusBlocked,
  StatusInfrastructureError,
  StatusToolError,
} from "../resultset/types.ts";
import { newExecution } from "../resultset/zero.ts";
import { entry, fakeCheck, planned, runState } from "./engine.testutil.ts";
import { execResult } from "./execution.ts";
import { blockedByPrerequisite } from "./prerequisites.ts";

// The reason codes of a dependent that does not run because of a prerequisite,
// told apart by what the Benchmark and the reader need to know: whose fault it
// is. The prerequisite and its dependent are made for the test.

function pair() {
  const install = planned({
    key: "x1",
    entry: entry("package.install"),
    check: fakeCheck({ status: "completed" }),
  });
  const dependent = planned({
    key: "x2",
    entry: entry("deps.tree"),
    check: fakeCheck({ status: "completed" }),
    needs: [install],
  });
  return { install, dependent };
}

test("a prerequisite that did not run in the Context blocks its dependent with prerequisite_not_run", (t) => {
  const { dependent } = pair();
  const r = runState(t);

  const blocked = blockedByPrerequisite(r, dependent);

  assert.ok(blocked !== null);
  assert.equal(blocked.exec.status, StatusBlocked);
  assert.equal(blocked.exec.reason_code, "prerequisite_not_run");
  assert.match(
    blocked.exec.reason ?? "",
    /^package\.install has to run first, but it did not run in this Context$/,
  );
});

test("a prerequisite that ended with a tool error blocks its dependent with prerequisite_failed_run, not the project's fault", (t) => {
  const { install, dependent } = pair();
  const r = runState(t);
  r.finish(
    install,
    execResult(
      install,
      newExecution({
        status: StatusToolError,
        reason_code: "npm_failed",
        reason: "npm ci exited with 1",
      }),
    ),
  );

  const blocked = blockedByPrerequisite(r, dependent);

  assert.ok(blocked !== null);
  assert.equal(blocked.exec.status, StatusBlocked);
  assert.equal(blocked.exec.reason_code, "prerequisite_failed_run");
  assert.match(
    blocked.exec.reason ?? "",
    /^package\.install did not complete \(tool_error\), so there is nothing to examine: npm ci exited with 1$/,
  );
});

test("a prerequisite with an infrastructure error hands its own, more specific reason code to the dependent", (t) => {
  const { install, dependent } = pair();
  const r = runState(t);
  r.finish(
    install,
    execResult(
      install,
      newExecution({
        status: StatusInfrastructureError,
        reason_code: "missing_registry_credentials",
        reason: "the registry asked for a login",
      }),
    ),
  );

  const blocked = blockedByPrerequisite(r, dependent);

  assert.ok(blocked !== null);
  assert.equal(blocked.exec.reason_code, "missing_registry_credentials");
});
