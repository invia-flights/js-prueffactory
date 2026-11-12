import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { type Scenario, standInDocker } from "../testkit/docker.testutil.ts";
import { call, project, tempDir } from "./cli.testutil.ts";
import { hardStop, withInterrupts } from "./interrupt.ts";
import { standInRun, type StandInRunOptions } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker of the test kit: nothing is copied before
// Docker answers, and an interrupt before anything started exits 130 (Go:
// cancel_test.go and the "before any file is copied" tests of cli_test.go).

// assertUntouched checks that nothing was copied into tmp or written under state.
function assertUntouched(tmp: string, state: string): void {
  assert.deepEqual(readdirSync(tmp), [], "the temporary folder is not empty");
  assert.ok(!existsSync(state), "the report folder tree was created");
}

function env(t: TestContext, path: string) {
  const tmp = tempDir(t);
  const state = join(tempDir(t), "state");
  return {
    tmp,
    state,
    env: { PATH: path, TMPDIR: tmp, XDG_STATE_HOME: state },
  };
}

// run drives main against the stand-in docker of the test kit, with a folder of
// its own for the copy of the Snapshot and for the report folder tree.
async function run(
  t: TestContext,
  scenario: Scenario,
  options: StandInRunOptions = {},
) {
  const tmp = tempDir(t);
  const state = join(tempDir(t), "state");
  const r = await standInRun(t, ["test", project(t)], scenario, {
    ...options,
    env: { TMPDIR: tmp, XDG_STATE_HOME: state },
  });
  return { r, tmp, state };
}

test("a missing docker CLI exits 3 before any file is copied", async (t) => {
  // Go: TestMissingDockerCLIExitsThreeBeforeAnyFileIsCopied
  const dir = project(t);
  const e = env(t, tempDir(t));
  const r = await call(e.env, "test", dir);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /docker CLI/);
  assertUntouched(e.tmp, e.state);
});

test("an unreachable daemon exits 3 before any file is copied", async (t) => {
  // Go: TestUnreachableDaemonExitsThreeBeforeAnyFileIsCopied
  const { r, tmp, state } = await run(t, {
    calls: [
      {
        match: "*",
        exit: 1,
        stderr:
          "Cannot connect to the Docker daemon at unix:///x.sock. Is the docker daemon running?\n",
      },
    ],
  });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /Docker daemon/);
  assert.equal(r.stdout, "");
  assertUntouched(tmp, state);
});

test("a daemon with a too old API exits 3 before any file is copied", async (t) => {
  // Go: TestADaemonWithATooOldAPIExitsThreeBeforeAnyFileIsCopied
  const { r, tmp, state } = await run(t, {
    daemon: {
      serverVersion: "19.03.0",
      apiVersion: "1.40",
      minApiVersion: "1.12",
    },
  });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /API/);
  assert.match(r.stderr, /1\.40/);
  assert.equal(r.stdout, "");
  assertUntouched(tmp, state);
});

test("an interrupt before anything started exits 130 without leaving files", async (t) => {
  // Go: TestAnInterruptBeforeAnythingStartedExitsOneThirtyWithoutLeavingFiles
  const ctl = new AbortController();
  ctl.abort();
  const { r, tmp, state } = await run(t, {}, { signal: ctl.signal });
  assert.equal(r.code, 130);
  assert.equal(r.stdout, "");
  assert.equal(
    r.stderr.endsWith(
      "js-prueffactory: interrupted before the Run started, no Report was written\n",
    ),
    true,
  );
  // Not one container, network or volume was made, and Docker was not called.
  assert.deepEqual(r.docker.created(), {
    containers: [],
    networks: [],
    volumes: [],
  });
  assert.deepEqual(r.docker.calls(), []);
  assertUntouched(tmp, state);
});

for (const stage of [
  { name: "the sweep", hang: "ps --all --filter *", call: ["ps", "--all"] },
  {
    name: "the removal of old toolset volumes",
    hang: "volume ls --quiet --filter label=js-prueffactory.cache=toolset*",
    call: ["volume", "ls", "--quiet"],
  },
]) {
  test(`an interrupt during ${stage.name} ends the same way: exit 130, no Report, no folder, no resource`, async (t) => {
    // The listing never answers; the signal ends while it waits.
    const ctl = new AbortController();
    const docker = standInDocker(t, {
      calls: [{ match: stage.hang, hang: true }],
    });
    const tmp = tempDir(t);
    const out = join(tempDir(t), "reports", "run");
    const running = standInRun(
      t,
      ["test", project(t), "--output-dir", out],
      {},
      { docker, signal: ctl.signal, env: { TMPDIR: tmp } },
    );
    const until = Date.now() + 60_000;
    while (
      !docker.calls().some((c) => stage.call.every((word, i) => c[i] === word))
    ) {
      assert.ok(Date.now() < until, `${stage.name} never started`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(existsSync(join(out, ".js-prueffactory-run")));
    ctl.abort();
    const r = await running;

    assert.equal(r.code, 130);
    assert.equal(r.stdout, "");
    assert.ok(
      r.stderr.endsWith(
        "js-prueffactory: interrupted before the Run started, no Report was written\n",
      ),
      r.stderr,
    );
    assert.ok(!existsSync(out), "the folder the Run created is left");
    assert.ok(
      !existsSync(join(out, "..")) || readdirSync(join(out, "..")).length === 0,
    );
    assert.deepEqual(readdirSync(tmp), []);
    assert.deepEqual(r.docker.created(), {
      containers: [],
      networks: [],
      volumes: [],
    });
  });
}

test("an interrupt while the Report is redacted exits 130 and writes no Report, no folder, no resource", async (t) => {
  // Spec 21 (finding S10): the Checks are over, redaction is the last step
  // before the files are written, and it ends on the interrupt.
  const ctl = new AbortController();
  const tmp = tempDir(t);
  const out = join(tempDir(t), "reports", "run");
  let interrupted = false;
  const r = await standInRun(
    t,
    ["test", project(t), "--output-dir", out],
    {},
    {
      signal: ctl.signal,
      env: { TMPDIR: tmp },
      onStderrLine: (line) => {
        if (line.includes("redacting the Report")) {
          interrupted = true;
          ctl.abort();
        }
      },
    },
  );
  assert.ok(interrupted, "the Run never reached redaction");
  assert.equal(r.code, 130);
  assert.equal(r.stdout, "");
  assert.ok(
    r.stderr.endsWith(
      "js-prueffactory: interrupted while redacting, no Report was written\n",
    ),
    r.stderr,
  );
  assert.ok(!existsSync(out), "the folder the Run created is left");
  assert.deepEqual(readdirSync(tmp), []);
  r.docker.assertNothingLeft();
});

// isAborted reads the flag through a call, so that TypeScript does not keep
// its value from before the interrupt.
const isAborted = (s: AbortSignal): boolean => s.aborted;

test("the first interrupt cancels, the second is the hard stop, later ones change nothing", () => {
  // Go: WithInterrupts (interrupt.go), driven as the cancel Docker tests do.
  const i = withInterrupts();
  const hard = hardStop(i.signal);
  assert.ok(hard !== null);
  assert.ok(!i.signal.aborted && !hard.aborted);
  i.interrupt();
  assert.ok(isAborted(i.signal) && !isAborted(hard));
  i.interrupt();
  assert.ok(isAborted(hard));
  i.interrupt();
  assert.equal(hardStop(new AbortController().signal), null);

  const stopped = withInterrupts();
  stopped.stop();
  stopped.interrupt();
  stopped.interrupt();
  assert.ok(hardStop(stopped.signal)?.aborted === false);
});
