import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  type Scenario,
  standInDocker,
  type StandInDocker,
} from "../testkit/docker.testutil.ts";
import { Driver } from "./driver.ts";
import { LockBusyError, takeLock } from "./lock.ts";
import { formatRFC3339 } from "../gocompat/time.ts";

// The lock container, on its own against the stand-in docker: the edges that a
// whole Run does not reach. A Run's behaviour is in internal/cli/toolset_lock.test.ts.

const lock = "jspf-lock-test";
const image = "node@sha256:img";

function driver(
  t: TestContext,
  scenario: Scenario = {},
): { d: Driver; docker: StandInDocker } {
  const docker = standInDocker(t, scenario);
  const d = new Driver(docker.exe, undefined).withScope({
    runID: "20250101T000001Z-me",
    host: "this-host",
    pid: process.pid,
    deadline: new Date(Date.now() + 3_600_000),
  });
  return { d, docker };
}

const options = {
  name: lock,
  image,
  stepMs: 200,
  pollMs: 20,
};

test("a lock is created with the labels that name its holder and a deadline of the step limit", async (t) => {
  const { d, docker } = driver(t);
  const before = Date.now();

  const held = await takeLock(d, new AbortController().signal, {
    ...options,
    stepMs: 90_000,
  });

  const line = docker.createCall();
  assert.match(line, /^create --name jspf-lock-test --pull never /);
  assert.match(line, /--label js-prueffactory\.lock=jspf-lock-test /);
  assert.match(line, /--label js-prueffactory\.run-id=20250101T000001Z-me /);
  assert.match(line, /--label js-prueffactory\.host=this-host /);
  assert.ok(
    line.includes(`--label js-prueffactory.pid=${String(process.pid)} `),
  );
  const taken = /js-prueffactory\.lock-taken=(\S+)/.exec(line)?.[1] ?? "";
  const deadline = /js-prueffactory\.deadline=(\S+)/.exec(line)?.[1] ?? "";
  // Whole seconds, as every label of a Run: the deadline is the step limit after the time it was taken.
  assert.ok(Math.abs(Date.parse(taken) - before) < 5_000, taken);
  assert.equal(Date.parse(deadline) - Date.parse(taken), 90_000);
  assert.deepEqual(docker.left().containers, [lock]);

  await held.release();
  assert.deepEqual(docker.left().containers, []);
});

test("a name that a container without the labels of a lock holds is waited for, and the giving-up names no holder", async (t) => {
  const { d, docker } = driver(t);
  docker.plant("container", lock, {});

  await assert.rejects(
    takeLock(d, new AbortController().signal, options),
    (err: unknown) => {
      assert.ok(err instanceof LockBusyError);
      assert.equal(err.lock, lock);
      assert.equal(err.holder, undefined);
      assert.match(err.message, /could not be identified/);
      return true;
    },
  );
  // It never removed what it could not judge.
  assert.deepEqual(docker.left().containers, [lock]);
});

test("a lock that this Run left earlier is a leftover and is taken over", async (t) => {
  const { d, docker } = driver(t);
  docker.plant("container", lock, {
    "js-prueffactory.lock": lock,
    "js-prueffactory.run-id": "20250101T000001Z-me",
    "js-prueffactory.host": "this-host",
    "js-prueffactory.pid": String(process.pid),
    "js-prueffactory.deadline": formatRFC3339(new Date(Date.now() + 3_600_000)),
    "js-prueffactory.lock-taken": formatRFC3339(new Date()),
  });

  const held = await takeLock(d, new AbortController().signal, options);

  assert.ok(docker.lines().includes(`rm --force ${lock}`));
  await held.release();
});

test("a waiter whose Run ends stops waiting with the context error", async (t) => {
  const { d, docker } = driver(t);
  docker.plant("container", lock, {});
  const ctl = new AbortController();
  setTimeout(() => {
    ctl.abort();
  }, 100);

  await assert.rejects(
    takeLock(d, ctl.signal, { ...options, stepMs: 60_000 }),
    /context canceled/,
  );
});

test("a lock that cannot be removed warns with the command that removes it, and the release does not throw", async (t) => {
  const { d } = driver(t, {
    calls: [
      {
        match: `rm --force ${lock}`,
        exit: 1,
        stderr: "Error response from daemon: device busy [stand-in]\n",
      },
    ],
  });
  const warnings: string[] = [];
  const held = await takeLock(d, new AbortController().signal, {
    ...options,
    warn: (line) => warnings.push(line),
  });

  await held.release();

  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /cannot remove the lock jspf-lock-test/);
  // The daemon's own words never go into the warning.
  assert.doesNotMatch(warnings[0] ?? "", /device busy|daemon/);
  assert.match(warnings[0] ?? "", /docker rm --force jspf-lock-test/);
});

test("a lock that is already gone when its holder gives it up is not a warning", async (t) => {
  const { d, docker } = driver(t);
  const warnings: string[] = [];
  const held = await takeLock(d, new AbortController().signal, {
    ...options,
    warn: (line) => warnings.push(line),
  });
  // A waiter took it over after the deadline and gave it up in turn.
  docker.takeUnexpected();
  await d.removeContainer(lock);

  await held.release();

  assert.deepEqual(warnings, []);
});

test("a failed removal of an abandoned lock is an error with its own cause", async (t) => {
  const { d, docker } = driver(t, {
    calls: [
      {
        match: `rm --force ${lock}`,
        exit: 1,
        stderr: "Error response from daemon: permission denied [stand-in]\n",
      },
    ],
  });
  docker.plant("container", lock, {
    "js-prueffactory.lock": lock,
    "js-prueffactory.run-id": "20250101T000000Z-gone",
    "js-prueffactory.host": "another-host",
    "js-prueffactory.pid": "4242",
    "js-prueffactory.deadline": formatRFC3339(new Date(Date.now() - 3_600_000)),
    "js-prueffactory.lock-taken": formatRFC3339(
      new Date(Date.now() - 7_200_000),
    ),
  });

  await assert.rejects(
    takeLock(d, new AbortController().signal, options),
    /cannot remove the abandoned lock jspf-lock-test: .*permission denied/,
  );
});
