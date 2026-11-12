import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import type { StandInDocker } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: how many Checks run at once follows the
// daemon's CPUs and its memory (spec "Clean end on every path", ticket 20,
// stories 48 and 49, finding E16).

const GiB = 1024 ** 3;

// Five Checks that each start containers; the project has what they look at.
const checks =
  "repository.shell,repository.dockerfile,repository.helm,security.secrets,schema.compile";

/**
 * peakRunning is the most containers that ran at the same moment, read from
 * the call record: a container runs from its `start` call until the next call
 * that names it (the inspect after its end, the copy of its files, its
 * removal). A call is recorded when it begins, so the order of the record is
 * the order of the beginnings.
 */
function peakRunning(docker: StandInDocker): number {
  const running = new Set<string>();
  let peak = 0;
  for (const call of docker.calls()) {
    const named = call.filter((a) => a.startsWith("jspf-"));
    if (call[0] === "start" && call.includes("--attach")) {
      for (const n of named) {
        running.add(n);
      }
      peak = Math.max(peak, running.size);
    } else {
      for (const n of named) {
        running.delete(n);
      }
    }
  }
  return peak;
}

/** runWith is a Run of the five Checks on a daemon with the given facts. */
async function runWith(
  t: Parameters<typeof copyProject>[0],
  cpus: number,
  memoryBytes: number,
): ReturnType<typeof standInRun> {
  const original = copyProject(t, "repository-files");
  return standInRun(t, ["test", original, "--only", checks], {
    daemon: { cpus, memoryBytes },
    // Every container takes a while, so that those that may run together do.
    fallback: { delayMs: 500 },
  });
}

describe("Checks in parallel follow the daemon", { concurrency: 3 }, () => {
  test("a daemon with 8 CPUs and 8 GiB runs at most two Checks at once, and stderr says that memory lowered the number, and the Report and report.md record it", async (t) => {
    const r = await runWith(t, 8, 8 * GiB);

    assert.ok(
      peakRunning(r.docker) <= 2,
      `peak ${String(peakRunning(r.docker))}`,
    );
    assert.ok(peakRunning(r.docker) >= 2, "no two containers ran together");
    assert.match(
      r.stderr,
      /memory of the Docker daemon \(8 GiB\) lowers the Checks in parallel from 4 to 2/,
    );
    assert.doesNotMatch(r.stderr, /may be stopped for lack of memory/);

    // The Report records the number with the other Docker facts.
    const docker = (r.report as unknown as { run: { docker: unknown } }).run
      .docker;
    assert.deepEqual(docker, {
      server_version: "29.4.0",
      api_version: "1.56",
      cpus: 8,
      memory_bytes: 8 * GiB,
      parallel_checks: 2,
    });
    const md = readFileSync(join(r.reportDir, "report.md"), "utf8");
    assert.match(md, /^- Checks in parallel: 2$/m);
  });

  test("a daemon with 8 CPUs and 3 GiB runs one Check at a time and warns that a container may be stopped for lack of memory", async (t) => {
    const r = await runWith(t, 8, 3 * GiB);

    assert.equal(peakRunning(r.docker), 1);
    assert.match(
      r.stderr,
      /memory of the Docker daemon \(3 GiB\) lowers the Checks in parallel from 4 to 1/,
    );
    assert.match(
      r.stderr,
      /warning: the Docker daemon has 3 GiB of memory, less than the 4 GiB of one container; a container may be stopped for lack of memory/,
    );
  });

  test("a daemon with 16 CPUs and 64 GiB runs four Checks at once and says nothing about memory", async (t) => {
    const r = await runWith(t, 16, 64 * GiB);

    assert.ok(
      peakRunning(r.docker) >= 3,
      `peak ${String(peakRunning(r.docker))}`,
    );
    assert.ok(peakRunning(r.docker) <= 4);
    assert.doesNotMatch(r.stderr, /lowers the Checks in parallel/);
    assert.doesNotMatch(r.stderr, /for lack of memory/);
  });
});
