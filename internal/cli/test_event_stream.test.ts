import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { full, type Full } from "./suites.testutil.ts";
import {
  endLine,
  eventFileOf,
  eventTestFile,
  foundLine,
  resultLine,
  wholeRun,
} from "./event_file.testutil.ts";

// Seam A with the stand-in docker (spec 15, ticket 18; T4): how tests.existing
// reads the event file of a Suite. node-test has no dependencies, so the
// default scenario runs its Suite in a container that exits with 0, and the
// event file is what the stand-in copies out of the events volume.

const existing = "tests.existing";

function run(t: TestContext, scenario: Scenario): Promise<StandInRun> {
  const original = copyProject(t, "node-test");
  return standInRun(t, ["test", original, "--only", existing], scenario);
}

function suiteOf(s: Full): Full["checks"][number] {
  const e = s.checks.filter((c) => c.check_id === existing && c.selected);
  assert.equal(e.length, 1, "one tests.existing execution");
  assert.ok(e[0] !== undefined);
  return e[0];
}

test(
  "a green Suite of 120,000 tests is counted whole, with no Gate",
  { timeout: 600_000 },
  async (t) => {
    const events = wholeRun(120_000);
    assert.ok(events.length > 32 << 20, "the event file is over 32 MiB");

    const r = await run(t, {
      containers: [eventFileOf(events)],
    });

    const s = full(r);
    const e = suiteOf(s);
    assert.equal(e.status, "completed", e.reason ?? "");
    assert.equal(e.gate, 0);
    assert.deepEqual(
      s.findings.filter((f) => f.check_id === existing),
      [],
    );
    assert.deepEqual(s.summary.test_cases, {
      passed: 120_000,
      failed: 0,
      skipped: 0,
      todo: 0,
      never_run: 0,
    });
    assert.equal(r.code, 0, r.stderr);
  },
);

/** limitationsOf are the Limitations of the Report that name the Check. */
function limitationsOf(s: Full): Full["limitations"] {
  return s.limitations.filter((l) => l.check_id === existing);
}

// A result line whose test title is 2 MiB long: over the line limit.
const hugeResult = (i: number): string =>
  JSON.stringify({
    ev: "result",
    id: i,
    outcome: "passed",
    duration: 1,
    err: null,
    file: eventTestFile,
    title: "x".repeat(2 << 20),
    fullTitle: "x".repeat(2 << 20),
    suitePath: [],
  }) + "\n";

test("a line of 2 MiB between ordinary events is skipped and counted, every later event arrives, and nothing is derived from the gap", async (t) => {
  const events = Buffer.from(
    [
      foundLine(1),
      resultLine(1),
      foundLine(2),
      hugeResult(2),
      foundLine(3),
      resultLine(3),
      endLine,
    ].join(""),
  );

  const r = await run(t, { containers: [eventFileOf(events)] });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "test_events_incomplete");
  assert.match(e.reason ?? "", /1 line .* longer than 1 MiB/);
  assert.equal(e.gate, 0);
  assert.deepEqual(
    s.findings.filter((f) => f.check_id === existing),
    [],
  );
  const gap = limitationsOf(s).filter(
    (l) => l.reason_code === "test_events_skipped",
  );
  assert.equal(gap.length, 1, JSON.stringify(limitationsOf(s)));
  assert.match(gap[0]?.message ?? "", /^1 line of the test event file was/);
  assert.match(gap[0]?.message ?? "", /longer than 1 MiB/);
  // Tests 1 and 3 have their results; test 2 lost its result in the gap and
  // is neither passed nor never run, so it is not counted.
  assert.equal(s.inventory.tests[0]?.found, 2);
  assert.deepEqual(s.summary.test_cases, {
    passed: 2,
    failed: 0,
    skipped: 0,
    todo: 0,
    never_run: 0,
  });
  assert.equal(r.code, 2, r.stderr);
});

test("a run that really stopped, with an event file that ends inside a test and a runner exit code other than 0, still gets its Gate", async (t) => {
  const events = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2)].join(""),
  );

  const r = await run(t, {
    containers: [
      eventFileOf(events),
      { match: { name: "tests-c-0002" }, exit: 1 },
    ],
  });

  const s = full(r);
  const e = suiteOf(s);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  const gate = s.findings.filter(
    (f) => f.check_id === existing && f.rule_id === "test-run-aborted",
  );
  assert.equal(gate.length, 1);
  assert.deepEqual(s.summary.test_cases, {
    passed: 1,
    failed: 0,
    skipped: 0,
    todo: 0,
    never_run: 1,
  });
  assert.deepEqual(
    limitationsOf(s).filter((l) => l.reason_code === "test_events_skipped"),
    [],
  );
  assert.equal(r.code, 1, r.stderr);
});

test(
  "the repeat runs of tests.flaky read their event files the same way",
  { timeout: 600_000 },
  async (t) => {
    const events = wholeRun(120_000);
    const original = copyProject(t, "node-test");

    const r = await standInRun(t, ["test", original, "--only", "tests.flaky"], {
      containers: [
        eventFileOf(events),
        eventFileOf(events, 2),
        eventFileOf(events, 3),
      ],
    });

    const s = full(r);
    const e = s.checks.find((c) => c.check_id === "tests.flaky" && c.selected);
    assert.ok(e !== undefined);
    assert.equal(e.status, "completed", e.reason ?? "");
    assert.equal(e.gate, 0);
    assert.deepEqual(
      s.findings.filter((f) => f.check_id === "tests.flaky"),
      [],
    );
    // A test the 32 MiB of captured output cut off would be one that "never
    // ran" in a repeat run and passed in the first: a Flaky test.
    assert.equal(s.metrics.find((m) => m.name === "flaky_tests")?.value, 0);
    assert.equal(r.code, 0, r.stderr);
  },
);

test("a repeat run with a gap in its event file makes tests.flaky partial, and the test whose result is in the gap is neither flaky nor never run", async (t) => {
  const whole = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2), resultLine(2), endLine].join(
      "",
    ),
  );
  const gap = Buffer.from(
    [foundLine(1), resultLine(1), foundLine(2), hugeResult(2), endLine].join(
      "",
    ),
  );
  const original = copyProject(t, "node-test");

  const r = await standInRun(t, ["test", original, "--only", "tests.flaky"], {
    containers: [
      eventFileOf(whole),
      eventFileOf(gap, 2),
      eventFileOf(whole, 3),
    ],
  });

  const s = full(r);
  const e = s.checks.find((c) => c.check_id === "tests.flaky" && c.selected);
  assert.ok(e !== undefined);
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "test_events_incomplete");
  assert.match(e.reason ?? "", /Run 2 of the suite/);
  assert.match(e.reason ?? "", /1 line .* longer than 1 MiB/);
  assert.deepEqual(
    s.findings.filter((f) => f.check_id === "tests.flaky"),
    [],
  );
  assert.equal(r.code, 2, r.stderr);
});
