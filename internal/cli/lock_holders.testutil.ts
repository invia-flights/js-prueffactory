// Helpers of the tests of the lock containers (toolset, advisory database,
// Kubernetes schemas): a holder that an earlier Run left in the stand-in
// daemon, and a wait for a progress line of a Run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";

import {
  LabelDeadline,
  LabelHost,
  LabelLock,
  LabelLockTaken,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
} from "../docker/driver.ts";
import { ownProcessStart, processNamespace } from "../docker/procid.ts";
import type { StandInDocker } from "../testkit/docker.testutil.ts";
import { formatRFC3339 } from "../gocompat/time.ts";

/** hour is an hour in milliseconds. */
export const hour = 3_600_000;

/** Holder is what the labels of a planted lock say about its holder. */
export interface Holder {
  runID: string;
  host: string;
  pid: number;
  start: string | undefined;
  namespace: string | undefined;
  deadline: Date;
  taken: Date;
}

/** deadPid is the number of a process that has ended. */
export function deadPid(): number {
  const r = spawnSync("true");
  assert.ok(r.pid > 0);
  return r.pid;
}

/** live is a holder that is this test process, a live Run on this machine. */
export function live(deadline: Date): Holder {
  return {
    runID: "20250101T000000Z-holder",
    host: hostname(),
    pid: process.pid,
    start: ownProcessStart(),
    namespace: processNamespace(),
    deadline,
    taken: new Date(Date.now() - 60_000),
  };
}

/** gone is a holder on another host whose time ran out, so only its deadline decides. */
export function gone(): Holder {
  return {
    runID: "20250101T000000Z-gone",
    host: "another-host",
    pid: 4242,
    start: "1",
    namespace: undefined,
    deadline: new Date(Date.now() - hour),
    taken: new Date(Date.now() - 2 * hour),
  };
}

/** plantLock makes the lock container exist as a holder of an earlier time left it. */
export function plantLock(
  docker: StandInDocker,
  lock: string,
  h: Holder,
): void {
  const labels: Record<string, string> = {
    [LabelRunID]: h.runID,
    [LabelHost]: h.host,
    [LabelPID]: String(h.pid),
    [LabelDeadline]: formatRFC3339(h.deadline),
    [LabelLock]: lock,
    [LabelLockTaken]: formatRFC3339(h.taken),
  };
  if (h.start !== undefined) {
    labels[LabelPIDStart] = h.start;
  }
  if (h.namespace !== undefined) {
    labels[LabelPIDNamespace] = h.namespace;
  }
  docker.plant("container", lock, labels);
}

/**
 * plantWhenPreparing plants the lock the moment the Run has swept and begins
 * to prepare, so that the sweep of the Run cannot be what removes it.
 */
export function plantWhenPreparing(
  docker: StandInDocker,
  lock: string,
  h: Holder,
): (line: string) => void {
  let planted = false;
  return (line) => {
    if (!planted && line.includes("preparing image")) {
      planted = true;
      plantLock(docker, lock, h);
    }
  };
}

/** reached resolves when a line has been written, and fails after a minute. */
export async function reached(lines: string[], text: string): Promise<void> {
  const until = Date.now() + 60_000;
  while (!lines.some((l) => l.includes(text))) {
    assert.ok(
      Date.now() < until,
      `no line with "${text}" in ${JSON.stringify(lines)}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** lockCreates are the `docker create` calls of a lock. */
export function lockCreates(docker: StandInDocker, lock: string): string[] {
  return docker.lines().filter((l) => l.startsWith(`create --name ${lock} `));
}

/** released is the index of the call that removes the lock by its ID, or -1. */
export function released(docker: StandInDocker, lock: string): number {
  return docker.lines().indexOf(`rm --force ${lock}`);
}
