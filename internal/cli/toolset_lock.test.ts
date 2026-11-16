import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { formatRFC3339 } from "../gocompat/time.ts";
import type { Limits } from "../limits/limits.ts";
import {
  type Scenario,
  type StandInDocker,
  standInDocker,
} from "../testkit/docker.testutil.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { version } from "../toolset/all.ts";
import { lockName } from "../toolvolume/toolvolume.ts";
import { interruptedRun } from "./interrupts.testutil.ts";
import {
  deadPid,
  gone,
  type Holder,
  hour,
  live,
  lockCreates,
  plantLock,
  plantWhenPreparing,
  reached,
  released,
} from "./lock_holders.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  assertCleanedUp,
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker of the test kit (spec 16, ticket 17; D5, D4):
// the lock of the toolset volume is a container in the Docker daemon, so that
// every Run on one daemon sees it. Two Runs of one process stand for two Runs
// on one daemon: they share the stand-in docker, which is the daemon's state.

const lock = lockName(version());

/**
 * emptyToolset is a scenario with an empty toolset volume: the probe of the
 * volume fails until an install has filled it. The install of a Run with a
 * gate is held until the test creates that file.
 */
function emptyToolset(gate?: string): Scenario {
  return {
    containers: [
      { match: { name: "toolset-probe" }, exit: 1, filledOnly: true },
      {
        match: { name: "toolset-install" },
        fills: true,
        ...(gate === undefined ? {} : { gate }),
      },
    ],
  };
}

const lintArgs = (t: TestContext): string[] => [
  "test",
  copyProject(t, "typed-js-handlers"),
  "--only",
  "lint.correctness",
];

/** start begins a Run that needs the toolset, ESLint, and nothing else of Docker. */
function start(
  t: TestContext,
  docker: StandInDocker,
  limits: Partial<Limits>,
  onLine: (line: string) => void = () => undefined,
): Promise<StandInRun> {
  return standInRun(
    t,
    lintArgs(t),
    {},
    {
      docker,
      limits: { cleanupLockWaitMs: 100, daemonLockPollMs: 20, ...limits },
      onStderrLine: onLine,
    },
  );
}

/** installs are the names of the containers that installed the toolset. */
function installs(docker: StandInDocker): string[] {
  return docker
    .created()
    .containers.filter((n) => n.endsWith("-toolset-install"));
}

test("two Runs on one daemon install the toolset once, and both complete", async (t) => {
  // A test that fails before it opens the gate must not leave a Run waiting.
  // The hook is the first of the test, so it runs before the folders go.
  const gates: string[] = [];
  t.after(() => {
    for (const g of gates) {
      writeFileSync(g, "");
    }
  });
  const gate = join(tempDir(t), "open");
  gates.push(gate);
  const docker = standInDocker(t, emptyToolset(gate));
  const first: string[] = [];
  const second: string[] = [];
  const one = start(t, docker, {}, (l) => first.push(l));
  await reached(first, "installing toolset");
  const two = start(t, docker, {}, (l) => second.push(l));
  await reached(second, "waiting for the toolset lock");
  // The second Run has had the time to start its own install, if it could.
  await new Promise((resolve) => setTimeout(resolve, 500));
  writeFileSync(gate, "");

  const [a, b] = [await one, await two];

  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  assert.equal(installs(docker).length, 1, installs(docker).join("\n"));
  // The second Run waited, found the volume filled and went on.
  assert.ok(second.some((l) => l.includes("reusing toolset volume")));
  assert.ok(
    lockCreates(docker, lock).length >= 3,
    "the second Run did not wait for the lock",
  );
  docker.assertNothingLeft();
});

test("the holder removes its lock after its install, before the Run's cleanup", async (t) => {
  const docker = standInDocker(t, emptyToolset());

  const r = await start(t, docker, {});

  assert.equal(r.code, 0, r.stderr);
  const lines = docker.lines();
  const rm = released(docker, lock);
  assert.ok(rm >= 0, `no removal of the lock in ${lines.join("\n")}`);
  const hold = lines.findIndex((l) =>
    /^create --name \S+-toolset-hold /.test(l),
  );
  assert.ok(rm > hold && hold > 0, "the lock went before the volume was held");
  // The lock goes in a call of its own, not in the cleanup at the end of the Run.
  const cleanup = lines.findLastIndex((l) =>
    l.startsWith("volume ls --filter label=js-prueffactory.run-id="),
  );
  assert.ok(rm < cleanup, "the lock stayed until the cleanup of the Run");
  assertCleanedUp(r);
});

test("the holder removes its lock after an install that failed", async (t) => {
  const docker = standInDocker(t, {
    containers: [
      { match: { name: "toolset-probe" }, exit: 1 },
      {
        match: { name: "toolset-install" },
        exit: 1,
        stderr: "npm error 401\n",
      },
    ],
  });

  const r = await start(t, docker, {});

  const lint = r.report.checks.find((c) => c.check_id === "lint.correctness");
  assert.equal(lint?.status, "infrastructure_error");
  assert.equal(lint.reason_code, "toolset_unavailable");
  assert.match(reasonOf(r, "lint.correctness"), /installing the tools failed/);
  assert.ok(released(docker, lock) > 0, "the lock was not removed");
  assertCleanedUp(r);
});

test("the holder removes its lock when the Run is interrupted during the install", async (t) => {
  const scenario: Scenario = {
    containers: [
      { match: { name: "toolset-probe" }, exit: 1 },
      { match: { name: "toolset-install" }, hang: true },
    ],
  };

  const r = await interruptedRun(t, lintArgs(t), scenario, /toolset-install/, {
    limits: { cleanupLockWaitMs: 100, daemonLockPollMs: 20 },
  });

  assert.equal(r.code, 130, r.stderr);
  assert.ok(released(r.docker, lock) > 0, "the lock was not removed");
  assertCleanedUp(r);
});

test("a lock whose deadline has passed is removed and taken over", async (t) => {
  const docker = standInDocker(t);
  // A Run on another host whose time ran out: its process cannot be looked at
  // from here, so its deadline decides.
  const r = await start(
    t,
    docker,
    {},
    plantWhenPreparing(docker, lock, gone()),
  );

  assert.equal(r.code, 0, r.stderr);
  // The sweep did not take it: the waiter did.
  assert.doesNotMatch(r.stderr, /removed \d+ leftover/);
  const lines = docker.lines();
  assert.equal(lockCreates(docker, lock).length, 2, lines.join("\n"));
  const removal = lines.indexOf(`rm --force ${lock}`);
  assert.ok(removal > 0);
  assert.ok(
    lines.indexOf(lockCreates(docker, lock)[0] ?? "") < removal &&
      removal < lines.lastIndexOf(lockCreates(docker, lock)[1] ?? ""),
    "the lock was not removed between the two attempts",
  );
  assertCleanedUp(r);
});

test("a lock whose holder is a dead process of this host is taken over before its deadline", async (t) => {
  const docker = standInDocker(t);
  const dead: Holder = {
    ...live(new Date(Date.now() + hour)),
    pid: deadPid(),
  };

  // The default step limit is twenty minutes, so a Run that waited for the
  // deadline would run into the time limit of the test.
  const r = await start(t, docker, {}, plantWhenPreparing(docker, lock, dead));

  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /removed \d+ leftover/);
  assert.equal(lockCreates(docker, lock).length, 2);
  assertCleanedUp(r);
});

test("a lock whose holder is alive is waited for until the step limit, and the Checks end cache_lock_busy naming the holder", async (t) => {
  const docker = standInDocker(t);
  const holder = live(new Date(Date.now() + hour));

  const r = await start(
    t,
    docker,
    { toolsetStepMs: 1_500 },
    plantWhenPreparing(docker, lock, holder),
  );

  const lint = r.report.checks.find((c) => c.check_id === "lint.correctness");
  assert.equal(lint?.status, "infrastructure_error");
  assert.equal(lint.reason_code, "cache_lock_busy");
  const reason = reasonOf(r, "lint.correctness");
  assert.ok(reason.includes(lock), reason);
  assert.ok(reason.includes(hostname()), reason);
  assert.ok(reason.includes(holder.runID), reason);
  assert.ok(reason.includes(formatRFC3339(holder.taken)), reason);
  // It waited and tried again, and never took the lock.
  assert.ok(
    lockCreates(docker, lock).length >= 3,
    lockCreates(docker, lock).join("\n"),
  );
  assert.equal(
    released(docker, lock),
    -1,
    "it removed a lock that is not its own",
  );
  assert.ok(docker.left().containers.includes(lock));
  assert.equal(installs(docker).length, 0);
  // The Run itself went on and ended; only the Checks that need the toolset did not run.
  assert.equal(r.report.run.status, "incomplete");
});

test("a lock that cannot be removed is one warning with the command that removes it, and no text of the daemon", async (t) => {
  const canary = "canary-text-of-the-daemon";
  const docker = standInDocker(t, {
    ...emptyToolset(),
    calls: [
      {
        match: `rm --force ${lock}`,
        exit: 1,
        stderr: `Error response from daemon: ${canary}\n`,
      },
    ],
  });

  const r = await start(t, docker, {});

  assert.equal(r.code, 0, r.stderr);
  const warnings = r.stderr
    .split("\n")
    .filter((l) => l.includes("cannot remove the lock"));
  assert.equal(warnings.length, 1, r.stderr);
  assert.ok(
    warnings[0]?.endsWith(
      `warning: cannot remove the lock ${lock}; remove it with: docker rm --force ${lock}`,
    ),
    warnings[0],
  );
  assert.doesNotMatch(r.stderr, new RegExp(canary));
});

test("the holder of a lock is shown without control characters and in a bounded length", async (t) => {
  const docker = standInDocker(t);
  const holder: Holder = {
    ...live(new Date(Date.now() + hour)),
    runID: "run\u001b[31mred\u0007",
    host: `host\u0001${"x".repeat(5_000)}`,
  };

  const r = await start(
    t,
    docker,
    { toolsetStepMs: 1_500 },
    plantWhenPreparing(docker, lock, holder),
  );

  const reason = reasonOf(r, "lint.correctness");
  assert.match(
    reason,
    new RegExp(`the lock ${lock} is held by Run \\(run ID with unusual`),
  );
  // eslint-disable-next-line no-control-regex -- the point of the test
  assert.doesNotMatch(reason, /[\u0000-\u001f\u007f]/);
  assert.ok(reason.length < 400, `${String(reason.length)} characters`);
  assert.ok(reason.includes(formatRFC3339(holder.taken)), reason);
});

test("a lock step that fails for another reason is reported with its own cause and never as busy", async (t) => {
  const docker = standInDocker(t, {
    calls: [
      {
        match: `create --name ${lock} *`,
        exit: 1,
        stderr:
          "Error response from daemon: no space left on device [stand-in]\n",
      },
    ],
  });

  const r = await start(t, docker, {});

  const lint = r.report.checks.find((c) => c.check_id === "lint.correctness");
  assert.equal(lint?.status, "infrastructure_error");
  assert.equal(lint.reason_code, "toolset_unavailable");
  const reason = reasonOf(r, "lint.correctness");
  assert.match(reason, /cannot create the lock container/);
  assert.match(reason, /no space left on device/);
  assert.doesNotMatch(reason, /busy|held/);
  // It did not retry a failure that waiting does not cure.
  assert.equal(lockCreates(docker, lock).length, 1);
});

test("the lock of a Run that died is removed by the sweep of the next Run", async (t) => {
  const docker = standInDocker(t);
  plantLock(docker, lock, {
    ...live(new Date(Date.now() + hour)),
    pid: deadPid(),
  });

  const r = await start(t, docker, {});

  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /removed 1 leftover Docker resource/);
  // The lock was free when the Run came to take it.
  assert.equal(lockCreates(docker, lock).length, 1);
  assertCleanedUp(r);
});
