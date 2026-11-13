// Seam A with a real Docker daemon: the compose file of app-services has a
// Postgres Service, an app service, a worker, a test service and a migrate
// service the Run does not start (spec honest-test-results, ticket 14,
// finding G1). Only migrate is an Init service. The root package names
// postgres as a host in its env file, so its Suite is marked and its failing
// test is no Gate; the package `other` names nothing, so its Suite is not
// marked and its failing test is a Gate. The app service gets the Limitation
// possible_init_service, because its nodemon command is not read; the worker
// and the test service get none, because the tool classified them.
//
// The variant without the migrate service has no Init service: every failing
// test is a Gate.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import {
  executionsOf,
  findingsOf,
  full,
  writeFiles,
} from "./suites.testutil.ts";

const existing = "tests.existing";
const initCode = "init_service_not_started";
const possible = "possible_init_service";

const composeWithoutMigrate = `services:
  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_HOST_AUTH_METHOD: trust

  app:
    build: .
    command: nodemon src/server.js
    depends_on:
      - postgres

  worker:
    build: .
    command: npm run worker
    depends_on:
      - postgres

  tests:
    build: .
    command: npm test
    depends_on:
      - postgres
`;

test("only migrate is an Init service, and a failing test of an unmarked Suite is a Gate", async (t) => {
  const original = copyProject(t, "app-services");

  const r = await realRun(t, ["test", original, "--only", existing]);

  assert.equal(
    r.code,
    1,
    `the unmarked Suite's failure is a Gate\n${r.stderr}`,
  );
  assertNothingLeft(r);
  const s = full(r);

  const marks = s.limitations.filter((l) => l.reason_code === initCode);
  assert.equal(marks.length, 1, JSON.stringify(s.limitations));
  assert.ok(
    marks[0]?.message.includes("Init service migrate"),
    marks[0]?.message,
  );

  const named = s.limitations.filter((l) => l.reason_code === possible);
  assert.equal(named.length, 1, JSON.stringify(s.limitations));
  assert.ok(
    named[0]?.message.startsWith("The compose service app may prepare"),
  );

  const fs = findingsOf(s, existing).filter((f) => f.rule_id === "test-failed");
  assert.equal(fs.length, 2, JSON.stringify(fs.map((f) => f.title)));
  for (const f of fs) {
    const inOther = f.locations.some((x) => x.path.startsWith("other/"));
    assert.equal(
      f.gate,
      inOther,
      `${f.title}: a Gate only in the unmarked package`,
    );
    assert.equal(f.confidence, inOther ? "confirmed" : "suspected", f.title);
  }
});

test("without the migrate service no Suite is marked and every failing test is a Gate", async (t) => {
  const original = copyProject(t, "app-services");
  writeFiles(original, { "docker-compose.yml": composeWithoutMigrate });

  const r = await realRun(t, ["test", original, "--only", existing]);

  assert.equal(r.code, 1, r.stderr);
  assertNothingLeft(r);
  const s = full(r);
  const executions = executionsOf(s, existing);
  assert.equal(executions.length, 2);
  for (const e of executions) {
    assert.equal(e.status, "completed", String(e.reason));
    assert.equal(e.gate, 1);
  }
  assert.deepEqual(
    s.limitations.filter((l) => l.reason_code === initCode),
    [],
  );
  for (const f of findingsOf(s, existing).filter(
    (x) => x.rule_id === "test-failed",
  )) {
    assert.equal(f.gate, true, f.title);
    assert.equal(f.confidence, "confirmed", f.title);
  }
});
