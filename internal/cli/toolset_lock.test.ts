import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import { type Scenario } from "../testkit/docker.testutil.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { type LockKind } from "../toolvolume/lock.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker of the test kit (spec 23, ticket 13; D14):
// the host-side lock of the toolset volume, which protects the install of the
// pinned tools into the shared volume `jspf-toolset-*`. Two Runs of one
// process stand for two Runs on one host: they share a cache folder and so
// the lock file, and each has a stand-in docker of its own.
//
// The lock has two kinds (internal/toolvolume/lock.ts): a flock on macOS and
// an owner file with a heartbeat everywhere else. The tests that need no kind
// run with every kind this system can take; the ones about the owner file run
// with it, on macOS through a Run that reports the platform linux.

const kinds: LockKind[] =
  process.platform === "darwin" ? ["flock", "owner-file"] : ["owner-file"];

/**
 * useLockKind makes the Runs of this test take a kind of lock. The
 * owner-file kind is the default everywhere but on macOS, where the test
 * lets the process say it is linux for as long as the test lasts. The tests
 * of this file do not run at the same time.
 */
function useLockKind(t: TestContext, kind: LockKind): void {
  if (kind === "owner-file" && process.platform === "darwin") {
    const own = Object.getOwnPropertyDescriptor(process, "platform");
    assert.ok(own !== undefined);
    Object.defineProperty(process, "platform", {
      ...own,
      value: "linux",
    });
    t.after(() => {
      Object.defineProperty(process, "platform", own);
    });
  }
}

/**
 * gatedInstall is a scenario with an empty toolset volume, which makes a Run
 * install the tools. The install of a Run with a gate is held until the test
 * creates that file.
 */
function gatedInstall(gate?: string): Scenario {
  return {
    containers: [
      { match: { name: "toolset-probe" }, exit: 1 },
      ...(gate === undefined
        ? []
        : [{ match: { name: "toolset-install" }, gate }]),
    ],
  };
}

/** A shared cache folder: both Runs read XDG_CACHE_HOME of the test. */
function cacheOf(t: TestContext): { env: Record<string, string>; dir: string } {
  const base = tempDir(t);
  return { env: { XDG_CACHE_HOME: base }, dir: join(base, "js-prueffactory") };
}

/** event is one progress line of a Run, with the name of the Run. */
interface Event {
  run: string;
  line: string;
  /** owner is whether the owner file existed when the line was written. */
  owner: boolean;
  /** touched is the modification time of the owner file then, or 0. */
  touched: number;
}

class Timeline {
  readonly events: Event[] = [];
  readonly ownerFile: string;

  constructor(ownerFile: string) {
    this.ownerFile = ownerFile;
  }

  hook(run: string): (line: string) => void {
    return (line) => {
      let touched = 0;
      try {
        touched = statSync(this.ownerFile).mtimeMs;
      } catch {
        // no owner file: flock, or the lock is not held
      }
      this.events.push({
        run,
        line,
        owner: touched > 0,
        touched,
      });
    };
  }

  /** at is the event of a Run with this text in its line. */
  at(run: string, text: string): Event {
    const e = this.events.find((x) => x.run === run && x.line.includes(text));
    assert.ok(
      e !== undefined,
      `no line of Run ${run} with ${JSON.stringify(text)} in ${JSON.stringify(
        this.events.filter((x) => x.run === run).map((x) => x.line),
      )}`,
    );
    return e;
  }

  index(e: Event): number {
    return this.events.indexOf(e);
  }
}

function start(
  t: TestContext,
  scenario: Scenario,
  env: Record<string, string>,
  limits: Partial<Limits>,
  onLine: (line: string) => void,
): Promise<StandInRun> {
  const original = copyProject(t, "typed-js-handlers");
  return standInRun(
    t,
    ["test", original, "--only", "lint.correctness"],
    scenario,
    {
      env,
      limits,
      onStderrLine: onLine,
    },
  );
}

/**
 * installing resolves when the Run has begun to install, which it does under
 * the lock, and fails when the Run ends without that.
 */
async function installing(
  timeline: Timeline,
  run: Promise<StandInRun>,
): Promise<void> {
  let ended = false;
  void run.then(() => {
    ended = true;
  });
  const until = Date.now() + 60_000;
  while (!timeline.events.some((e) => e.line.includes("installing toolset"))) {
    assert.ok(!ended, "the Run ended without installing");
    assert.ok(Date.now() < until, "the Run did not begin to install");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** installs says whether the Run's stand-in saw a toolset install. */
function installed(r: StandInRun): boolean {
  return r.docker.lines().some((l) => / jspf-\S+-toolset-install /.test(l));
}

/** reached resolves when a line of the Run has been written, and fails after a minute. */
async function reached(
  timeline: Timeline,
  run: string,
  text: string,
): Promise<void> {
  const until = Date.now() + 60_000;
  while (!timeline.events.some((e) => e.run === run && e.line.includes(text))) {
    assert.ok(Date.now() < until, `Run ${run} never wrote "${text}"`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface TwoRuns {
  timeline: Timeline;
  cache: ReturnType<typeof cacheOf>;
  first: StandInRun;
  second: StandInRun;
}

/**
 * twoRuns starts a Run whose install is held, starts a second Run when the
 * first has the lock, lets the second wait for holdMs after it began to wait
 * and then lets the install of the first end. Both Runs must end.
 */
async function twoRuns(
  t: TestContext,
  kind: LockKind,
  limits: Partial<Limits>,
  holdMs: number,
): Promise<TwoRuns> {
  // A test that fails before it opens the gate must not leave a Run waiting.
  // The hook is the first of the test, so it runs before the folders go.
  const gates: string[] = [];
  t.after(() => {
    for (const g of gates) {
      writeFileSync(g, "");
    }
  });
  useLockKind(t, kind);
  const cache = cacheOf(t);
  const timeline = new Timeline(join(cache.dir, "toolset.lock.owner"));
  const gate = join(tempDir(t), "open");
  gates.push(gate);
  // The cleanup at the start of the second Run does not wait for the lock.
  const both = { ...limits, cleanupLockWaitMs: 100 };
  const first = start(
    t,
    gatedInstall(gate),
    cache.env,
    both,
    timeline.hook("first"),
  );
  await installing(timeline, first);
  const second = start(
    t,
    gatedInstall(),
    cache.env,
    both,
    timeline.hook("second"),
  );
  await reached(timeline, "second", "waiting for the toolset lock");
  await new Promise((resolve) => setTimeout(resolve, holdMs));
  writeFileSync(gate, "");
  return { timeline, cache, first: await first, second: await second };
}

for (const kind of kinds) {
  test(`${kind}: an install that takes longer than the stale limit keeps its lock, and a Run that starts meanwhile waits for it`, async (t) => {
    // The second Run waits for a third longer than the lock may stay
    // untouched. A holder that stopped showing that it is alive would lose
    // the lock to it after 6 s. The limit is long next to the pauses of the
    // test process on a loaded machine: both Runs and the heartbeat share its
    // event loop, and a pause longer than the limit looks like a dead holder.
    const { timeline, cache, first, second } = await twoRuns(
      t,
      kind,
      { lockHeartbeatMs: 50, lockStaleAfterMs: 6_000, lockPollMs: 20 },
      8_000,
    );

    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    const began = timeline.at("first", "installing toolset");
    const done = timeline.at("first", "installed toolset");
    const secondInstalling = timeline.at("second", "installing toolset");
    // The second Run's cleanup found the lock busy and went on.
    assert.match(
      second.stderr,
      /not cleaning up old toolset volumes now: the toolset lock is busy/,
    );
    // It waited for the first Run to finish and only then installed itself.
    assert.ok(
      timeline.index(done) < timeline.index(secondInstalling),
      `the second Run installed before the first had finished:\n${timeline.events.map((e) => `${e.run}: ${e.line}`).join("\n")}`,
    );
    assert.equal(installed(first) && installed(second), true);
    // The lock was held from before the install until after it.
    if (kind === "owner-file") {
      assert.equal(began.owner, true, "no lock before the install");
      assert.equal(done.owner, true, "no lock after the install");
      assert.ok(
        done.touched > began.touched,
        "the holder never showed that it is alive during its install",
      );
      assert.equal(
        existsSync(join(cache.dir, "toolset.lock.owner")),
        false,
        "the lock is left behind",
      );
    }
  });

  test(`${kind}: a Run that starts while another holds the lock waits and gets it after the first ends`, async (t) => {
    const { timeline, first, second } = await twoRuns(
      t,
      kind,
      { lockPollMs: 20 },
      300,
    );

    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    // The second Run got the lock only after the first had installed. Its own
    // stand-in has an empty volume, so it installs after that.
    const waiting = timeline.at("second", "waiting for the toolset lock");
    const done = timeline.at("first", "installed toolset");
    const installing = timeline.at("second", "installing toolset");
    assert.ok(timeline.index(waiting) < timeline.index(done));
    assert.ok(timeline.index(done) < timeline.index(installing));
  });
}

// The rest is about the owner file only: the flock of macOS is released by the
// kernel when its holder dies, so a left-over lock does not exist there.
const ownerFile = (dir: string): string => join(dir, "toolset.lock.owner");

function leaveOwner(dir: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(ownerFile(dir), content);
}

test(
  "owner-file: a lock left by a Run on another host is taken over after the stale limit, not before",
  { timeout: 60_000 },
  async (t) => {
    useLockKind(t, "owner-file");
    const cache = cacheOf(t);
    const timeline = new Timeline(ownerFile(cache.dir));
    // A Run on another host whose lock nobody touches any more; its process
    // cannot be looked at from here, so only its age tells.
    const before = Date.now();
    leaveOwner(cache.dir, "4242 some-other-host 0123456789abcdef\n");

    const r = await start(
      t,
      {},
      cache.env,
      { lockStaleAfterMs: 1_500, lockPollMs: 20, cleanupLockWaitMs: 100 },
      timeline.hook("run"),
    );

    assert.equal(r.code, 0, r.stderr);
    timeline.at("run", "reusing toolset volume");
    // The line is written when the Run has the lock. The lock file was written
    // at `before` at the earliest, so the Run waited for the limit.
    assert.ok(
      Date.now() >= before + 1_500,
      "the Run took the lock before the limit was over",
    );
    assert.equal(existsSync(ownerFile(cache.dir)), false);
  },
);

test(
  "owner-file: a lock left by a Run of this host that died is taken over at once",
  { timeout: 60_000 },
  async (t) => {
    useLockKind(t, "owner-file");
    const cache = cacheOf(t);
    // The PID of a process that has ended.
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(dead.pid > 0);
    leaveOwner(
      cache.dir,
      `${String(dead.pid)} ${hostname()} 0123456789abcdef\n`,
    );
    // The file is fresh: only the dead process tells that it is abandoned. The
    // default stale limit is two minutes, so a Run that waited for it would
    // run into the timeout of this test.
    const r = await start(
      t,
      {},
      cache.env,
      { lockPollMs: 20, cleanupLockWaitMs: 100 },
      () => undefined,
    );

    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /reusing toolset volume/);
  },
);

test("owner-file: a lock that its live holder keeps touching is not taken over", async (t) => {
  useLockKind(t, "owner-file");
  const cache = cacheOf(t);
  // A live process of this host, here the test itself, with a fresh lock.
  leaveOwner(
    cache.dir,
    `${String(process.pid)} ${hostname()} 0123456789abcdef\n`,
  );
  const touch = setInterval(() => {
    const now = new Date();
    utimesSync(ownerFile(cache.dir), now, now);
  }, 20);
  t.after(() => {
    clearInterval(touch);
  });
  const abort = new AbortController();
  const original = copyProject(t, "typed-js-handlers");
  const run = standInRun(
    t,
    ["test", original, "--only", "lint.correctness"],
    {},
    {
      env: cache.env,
      limits: {
        lockStaleAfterMs: 3_000,
        lockPollMs: 20,
        cleanupLockWaitMs: 100,
      },
      signal: abort.signal,
    },
  );
  // Longer than the stale limit later the Run still waits. The limit is long
  // next to the pauses of the test process on a loaded machine, which touches
  // the file from the same event loop that the Run polls it from.
  await new Promise((resolve) => setTimeout(resolve, 4_500));
  assert.equal(existsSync(ownerFile(cache.dir)), true);
  abort.abort();
  const r = await run;
  assert.notEqual(r.code, 0);
});
