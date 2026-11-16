import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import type { Scenario } from "../testkit/docker.testutil.ts";
import {
  endLine,
  eventFileOf,
  failedResultLine,
  foundLine,
  resultLine,
} from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { full, type Full, limitationOf } from "./suites.testutil.ts";

// Seam A with the stand-in docker (spec 17, ticket 01; findings T1, T9): a
// Suite is `completed` only when the events and the way the test process
// ended agree. The test container of the node-test project is tests-c-0002,
// and the event file is what the stand-in copies out of the events volume.

const existing = "tests.existing";
const notRecorded = "test-failures-not-recorded";

function run(
  t: TestContext,
  scenario: Scenario,
  limits: Partial<Limits> = {},
): Promise<StandInRun> {
  const original = copyProject(t, "node-test");
  return standInRun(t, ["test", original, "--only", existing], scenario, {
    limits,
  });
}

function suiteOf(s: Full): Full["checks"][number] {
  const e = s.checks.filter((c) => c.check_id === existing && c.selected);
  assert.equal(e.length, 1, "one tests.existing execution");
  assert.ok(e[0] !== undefined);
  return e[0];
}

function rulesOf(s: Full): string[] {
  return s.findings
    .filter((f) => f.check_id === existing)
    .map((f) => f.rule_id ?? "");
}

const threePassed = Buffer.from(
  [
    foundLine(1),
    resultLine(1),
    foundLine(2),
    resultLine(2),
    foundLine(3),
    resultLine(3),
    endLine,
  ].join(""),
);

test("a runner that exits with 1 after the end event, with no failure recorded, is partial with test_results_incomplete and the Gate test-failures-not-recorded", async (t) => {
  const r = await run(t, {
    containers: [
      eventFileOf(threePassed),
      {
        match: { name: "tests-c-0002" },
        exit: 1,
        stderr: "# fail 1\nthe runner says that a test failed\n",
      },
    ],
  });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "partial", r.stderr);
  assert.equal(e.reason_code, "test_results_incomplete");
  assert.match(e.reason ?? "", /exited with code 1/);
  assert.equal(e.gate, 1);
  assert.deepEqual(rulesOf(s), [notRecorded]);
  const f = s.findings.find((x) => x.rule_id === notRecorded);
  assert.ok(f !== undefined);
  assert.equal(f.gate, true);
  assert.equal(f.severity, "error");
  assert.equal(
    f.title,
    "The test run failed, but no failing test was recorded",
  );
  assert.match(f.message, /exited with code 1/);
  assert.match(f.message, /results were lost/);
  assert.equal(f.locations[0]?.path, "package.json");
  assert.equal(f.evidence[0]?.kind, "tool_output");
  assert.match(f.evidence[0].text, /the runner says that a test failed/);
  assert.equal(s.summary.test_cases.passed, 3);
  assert.equal(r.code, 1, r.stderr);
});

test("the Gate for a lost failure fires for the exit code 7 of a timer that throws after the last test, and a test without a result is never run without the --grep wording", async (t) => {
  const events = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2), endLine].join(""),
  );
  const r = await run(t, {
    containers: [
      eventFileOf(events),
      { match: { name: "tests-c-0002" }, exit: 7 },
    ],
  });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "test_results_incomplete");
  assert.match(e.reason ?? "", /exited with code 7/);
  assert.deepEqual(rulesOf(s), [notRecorded]);
  const never = s.test_cases.filter((c) => c.outcome === "never_run");
  assert.equal(never.length, 1);
  assert.doesNotMatch(never[0]?.never_run_reason ?? "", /--grep/);
  assert.match(never[0]?.never_run_reason ?? "", /exited with code 7/);
  assert.equal(r.code, 1, r.stderr);
});

for (const exit of [0, 1, 7]) {
  test(`an ended run with a failure recorded is completed and the failing test is the Gate, for the exit code ${String(exit)}`, async (t) => {
    const events = Buffer.from(
      [
        foundLine(1),
        resultLine(1),
        foundLine(2),
        failedResultLine(2),
        endLine,
      ].join(""),
    );
    const r = await run(t, {
      containers: [
        eventFileOf(events),
        { match: { name: "tests-c-0002" }, exit },
      ],
    });

    const s = full(r);
    const e = suiteOf(s);
    assert.equal(e.status, "completed", r.stderr);
    assert.equal(e.gate, 1);
    const fs = s.findings.filter((f) => f.check_id === existing);
    assert.equal(fs.length, 1, JSON.stringify(fs));
    assert.equal(fs[0]?.gate, true);
    assert.notEqual(fs[0].rule_id, notRecorded);
    assert.equal(r.code, 1, r.stderr);
  });
}

test("an ended run with no failure and exit code 0 is completed with no Finding", async (t) => {
  const r = await run(t, { containers: [eventFileOf(threePassed)] });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "completed", r.stderr);
  assert.equal(e.gate, 0);
  assert.deepEqual(rulesOf(s), []);
  assert.equal(limitationOf(s, "test_process_exited_early"), undefined);
  assert.equal(r.code, 0, r.stderr);
});

test("a node:test run that ends itself with 0 before the end event keeps the Gate test-run-aborted even when every announced test passed, because node:test announces a test only when it reaches it", async (t) => {
  const events = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2), resultLine(2)].join(""),
  );
  const r = await run(t, { containers: [eventFileOf(events)] });

  const s = full(r);
  assert.deepEqual(rulesOf(s), ["test-run-aborted"]);
  assert.equal(limitationOf(s, "test_process_exited_early"), undefined);
  assert.equal(r.code, 1, r.stderr);
});

test("a missing end event with a test that has no result keeps the Gate test-run-aborted, even for exit code 0", async (t) => {
  const events = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2)].join(""),
  );
  const r = await run(t, { containers: [eventFileOf(events)] });

  const s = full(r);
  assert.equal(suiteOf(s).status, "completed");
  assert.deepEqual(rulesOf(s), ["test-run-aborted"]);
  assert.equal(limitationOf(s, "test_process_exited_early"), undefined);
  assert.equal(r.code, 1, r.stderr);
});

test("a missing end event with every test passed and a non-zero exit code keeps the Gate test-run-aborted", async (t) => {
  const events = Buffer.from([foundLine(1), resultLine(1)].join(""));
  const r = await run(t, {
    containers: [
      eventFileOf(events),
      { match: { name: "tests-c-0002" }, exit: 3 },
    ],
  });

  const s = full(r);
  assert.deepEqual(rulesOf(s), ["test-run-aborted"]);
  assert.equal(limitationOf(s, "test_process_exited_early"), undefined);
  assert.equal(r.code, 1, r.stderr);
});

test("a missing end event with a failed test and exit code 0 keeps the Gate test-run-aborted next to the failing test", async (t) => {
  const events = Buffer.from([foundLine(1), failedResultLine(1)].join(""));
  const r = await run(t, { containers: [eventFileOf(events)] });

  const s = full(r);
  assert.ok(
    rulesOf(s).includes("test-run-aborted"),
    JSON.stringify(rulesOf(s)),
  );
  assert.equal(limitationOf(s, "test_process_exited_early"), undefined);
  assert.equal(r.code, 1, r.stderr);
});

test("a missing end event with no announced test keeps the Gate test-run-aborted, even for exit code 0", async (t) => {
  const events = Buffer.from(
    JSON.stringify({ ev: "config", bail: false }) + "\n",
  );
  const r = await run(t, { containers: [eventFileOf(events)] });

  const s = full(r);
  assert.deepEqual(rulesOf(s), ["test-run-aborted"]);
  assert.equal(limitationOf(s, "test_process_exited_early"), undefined);
});

// What the tool itself stops is never read as the runner's verdict.

test("a process that the grace stop ended, after the end event and with no failure recorded, is completed and does not fire the new Gate", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        eventFileOf(threePassed),
        { match: { name: "tests-c-0002" }, hang: true, printsEndMarker: true },
      ],
    },
    { exitGraceMs: 300 },
  );

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "completed", r.stderr);
  assert.equal(e.tool?.exit_code, 137);
  assert.ok(!rulesOf(s).includes(notRecorded), JSON.stringify(rulesOf(s)));
});

test("a run that ran into its time limit with the end event written and no failure recorded does not fire the new Gate", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        eventFileOf(threePassed),
        { match: { name: "tests-c-0002" }, hang: true },
      ],
    },
    { suiteRunMs: 3_000 },
  );

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "timed_out", r.stderr);
  assert.ok(!rulesOf(s).includes(notRecorded));
});

test("a process that the kernel killed for memory, after the end event and with no failure recorded, does not fire the new Gate", async (t) => {
  const r = await run(t, {
    containers: [
      eventFileOf(threePassed),
      { match: { name: "tests-c-0002" }, exit: 137, oomKilled: true },
    ],
  });

  const s = full(r);
  const e = suiteOf(s);
  assert.notEqual(e.reason_code, "test_results_incomplete");
  assert.ok(!rulesOf(s).includes(notRecorded));
});

test("a process that the kernel killed for memory before the end event is partial with out_of_memory, as before", async (t) => {
  const events = Buffer.from([foundLine(1), resultLine(1)].join(""));
  const r = await run(t, {
    containers: [
      eventFileOf(events),
      { match: { name: "tests-c-0002" }, exit: 137, oomKilled: true },
    ],
  });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "out_of_memory");
  assert.deepEqual(rulesOf(s), []);
});

// The Mocha path judges its runs by the same rule.

const mochaManifest = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"name":"mocha","version":"10.8.2","bin":"./bin/mocha.js"}',
};

test("a Mocha run that exits with 1 after the end event, with no failure recorded, is partial with the Gate test-failures-not-recorded", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", existing], {
    containers: [
      mochaManifest,
      eventFileOf(threePassed),
      { match: { name: "tests-c-0002" }, exit: 1 },
    ],
  });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "partial", r.stderr);
  assert.equal(e.reason_code, "test_results_incomplete");
  assert.deepEqual(rulesOf(s), [notRecorded]);
  assert.equal(r.code, 1, r.stderr);
});

test("a Mocha run whose process ended itself with 0 before the end event, after every announced test passed, is completed with the Limitation test_process_exited_early", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const events = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2), resultLine(2)].join(""),
  );

  const r = await standInRun(t, ["test", original, "--only", existing], {
    containers: [mochaManifest, eventFileOf(events)],
  });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "completed", r.stderr);
  assert.equal(e.gate, 0);
  assert.deepEqual(rulesOf(s), []);
  const l = limitationOf(s, "test_process_exited_early");
  assert.ok(l !== undefined, JSON.stringify(s.limitations));
  assert.equal(
    l.message,
    "The test process of Suite `scripts.test` ended itself with exit code 0 before the runner finished. Every announced test had passed. Open resources are not known for this run.",
  );
  assert.equal(l.check_id, existing);
  assert.equal(s.summary.test_cases.passed, 2);
  assert.equal(r.code, 0, r.stderr);
});

test("a Mocha run with a test that has no result, or in parallel mode where the tests are not all announced, keeps the Gate test-run-aborted for exit code 0", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const unfinished = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2)].join(""),
  );
  const parallel = Buffer.from(
    [
      JSON.stringify({ ev: "partial", reason: "parallel" }) + "\n",
      foundLine(1),
      resultLine(1),
    ].join(""),
  );

  for (const events of [unfinished, parallel]) {
    const r = await standInRun(t, ["test", original, "--only", existing], {
      containers: [mochaManifest, eventFileOf(events)],
    });

    const s = full(r);
    assert.deepEqual(rulesOf(s), ["test-run-aborted"]);
    assert.equal(limitationOf(s, "test_process_exited_early"), undefined);
    assert.equal(r.code, 1, r.stderr);
  }
});
