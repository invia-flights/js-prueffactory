import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";

import {
  ownProcessStart,
  processNamespace,
  processStart,
  realProcesses,
} from "./procid.ts";

test("a process is looked at by its number and its start time", () => {
  const procs = realProcesses();
  const start = ownProcessStart();
  assert.match(start ?? "", /^\d+$/);
  assert.equal(processStart(process.pid), start);
  assert.deepEqual(procs.look(process.pid), { running: true, start });

  const ended = spawnSync("true").pid;
  assert.deepEqual(realProcesses().look(ended), { running: false });
  assert.equal(processStart(ended), undefined);
});

test("a running process of another program has a start time too", async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    const pid = child.pid;
    assert.ok(pid !== undefined);
    const look = realProcesses().look(pid);
    assert.ok(look.running);
    assert.match(look.start ?? "", /^\d+$/);
  } finally {
    child.kill();
    await new Promise((resolve) => child.once("close", resolve));
  }
});

test("the process namespace is named on Linux and nowhere else", () => {
  if (process.platform === "linux") {
    assert.match(processNamespace() ?? "", /^pid:\[\d+\]$/);
  } else {
    assert.equal(processNamespace(), undefined);
  }
});
