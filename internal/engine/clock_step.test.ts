import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";

import { Logger } from "../progress/progress.ts";
import { StatusCompleted } from "../resultset/types.ts";
import {
  executeOne,
  fakeCheck,
  Lines,
  planned,
  runProject,
  runState,
} from "./engine.testutil.ts";

// The wall clock of the host can be set while a Run is going: an NTP step, a
// VM that resumes, an operator. The Report must stay valid: no duration below
// zero (the schema's minimum), no finished_at before its started_at.

const demo = {
  "package.json": `{"name":"demo"}`,
  "index.js": "module.exports = 1;\n",
};

const wallClockAt = new Date("2026-11-12T10:00:00Z").getTime();

/** frozenWallClock makes Date a clock the test sets; the timers keep real time. */
function frozenWallClock(t: TestContext): (deltaMs: number) => void {
  mock.timers.enable({ apis: ["Date"], now: wallClockAt });
  t.after(() => {
    mock.timers.reset();
  });
  let now = wallClockAt;
  return (deltaMs) => {
    now += deltaMs;
    mock.timers.setTime(now);
  };
}

test("an execution that ran while the wall clock was set back two seconds has a duration of at least 0", async (t) => {
  const step = frozenWallClock(t);
  const p = planned({
    check: fakeCheck(() => {
      step(-2000);
      return Promise.resolve({ status: StatusCompleted });
    }),
  });
  const res = await executeOne(runState(t), p);
  assert.ok(res.exec.duration_ms !== null);
  assert.ok(
    res.exec.duration_ms >= 0,
    `duration_ms is ${String(res.exec.duration_ms)}`,
  );
  assert.equal(res.exec.started_at?.getTime(), wallClockAt);
});

for (const [name, deltaMs] of [
  ["back", -2000],
  ["forward", 3_600_000],
] as const) {
  test(`a Run whose wall clock was set ${name} while it ran reports durations of at least 0 and finished_at not before started_at`, async (t) => {
    const step = frozenWallClock(t);
    // The step happens in the middle of the Run, at a progress line.
    let stepped = false;
    const lines = new (class extends Lines {
      override _write(
        chunk: Buffer,
        enc: BufferEncoding,
        done: (err?: Error | null) => void,
      ): void {
        if (!stepped && chunk.toString().includes(" discovered ")) {
          stepped = true;
          step(deltaMs);
        }
        super._write(chunk, enc, done);
      }
    })();
    const log = new Logger(lines);
    const { report } = await runProject(t, demo, null, {
      log,
      start: new Date(wallClockAt),
    });
    assert.ok(stepped, "the test stepped the clock during the Run");
    const run = report.run as {
      started_at: string;
      finished_at: string;
      duration_ms: number;
    };
    assert.ok(run.duration_ms >= 0, `run duration ${String(run.duration_ms)}`);
    assert.ok(
      Date.parse(run.finished_at) >= Date.parse(run.started_at),
      `finished_at ${run.finished_at} is before started_at ${run.started_at}`,
    );
    assert.equal(
      Date.parse(run.finished_at) - Date.parse(run.started_at),
      run.duration_ms,
      "finished_at is started_at plus the measured duration",
    );
    assert.equal(run.started_at, "2026-11-12T10:00:00Z");
    for (const e of report.checks as unknown as {
      duration_ms: number | null;
    }[]) {
      assert.ok(
        e.duration_ms === null || e.duration_ms >= 0,
        `execution duration ${String(e.duration_ms)}`,
      );
    }
  });
}
