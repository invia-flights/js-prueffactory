import assert from "node:assert/strict";
import { test } from "node:test";

import { bigLockfile } from "../checks/lockfile_scale.testutil.ts";
import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a Run whose lockfile has 16,000 entries
// that each get a warning. A Check of the lockfile ends with the time limit of
// the Check or with an interrupt of the Run, as every other Check does, and
// not after the minutes that a scan of the lockfile per Finding takes.

const testTimeout = 120_000;

function project(t: Parameters<typeof tempDir>[0]): string {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": '{"name":"big","version":"1.0.0"}',
    "package-lock.json": bigLockfile(16_000),
  });
  return dir;
}

/** Stamps notes when the Run says that a Check started and when it finished. */
function stamps(): {
  onLine: (line: string) => void;
  started: number;
  finished: number;
} {
  const s = {
    started: 0,
    finished: 0,
    onLine: (line: string): void => {
      if (line.includes("running security.integrity")) s.started = Date.now();
      if (line.includes("finished security.integrity")) s.finished = Date.now();
    },
  };
  return s;
}

test(
  "security.integrity on 16,000 warned entries ends timed_out within seconds of its time limit",
  { timeout: testTimeout },
  async (t) => {
    const seen = stamps();

    const r = await standInRun(
      t,
      ["test", project(t), "--only", "security.integrity"],
      {},
      { limits: { checkMs: 30 }, onStderrLine: seen.onLine },
    );

    const exec = r.report.checks.find(
      (c) => c.check_id === "security.integrity",
    );
    assert.equal(exec?.status, "timed_out", r.stderr);
    assert.equal(exec.reason_code, "timeout");
    assert.ok(seen.started > 0 && seen.finished >= seen.started, r.stderr);
    assert.ok(seen.finished - seen.started < 5_000);
    assert.equal(r.code, 2);
  },
);

test(
  "an interrupt of the Run ends security.integrity on 16,000 warned entries cancelled within seconds",
  { timeout: testTimeout },
  async (t) => {
    const controller = new AbortController();
    const seen = stamps();
    let interruptedAt = 0;

    const r = await standInRun(
      t,
      ["test", project(t), "--only", "security.integrity"],
      {},
      {
        signal: controller.signal,
        onStderrLine: (line) => {
          seen.onLine(line);
          if (line.includes("running security.integrity")) {
            interruptedAt = Date.now();
            controller.abort();
          }
        },
      },
    );

    const exec = r.report.checks.find(
      (c) => c.check_id === "security.integrity",
    );
    assert.equal(exec?.status, "cancelled", r.stderr);
    assert.equal(exec.reason_code, "cancelled");
    assert.ok(interruptedAt > 0, r.stderr);
    assert.ok(seen.finished - interruptedAt < 5_000);
  },
);
