// The real program as a child process, with the stand-in docker on its PATH:
// the signal wiring of main.ts and the Node version guard of the entry script,
// which no test that calls cli.main in-process can reach. The hung container
// stands for a Check that is still running when the user presses Ctrl-C.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { main } from "../../internal/cli/cli.ts";
import { tempDir } from "../../internal/cli/cli.testutil.ts";
import { copyProject } from "../../internal/cli/realrun.testutil.ts";
import { standInEnv } from "../../internal/cli/standin_run.testutil.ts";
import { assertNoTrustedTextRepair } from "../../internal/testkit/trusted_text.testutil.ts";
import { LineHook } from "../../internal/cli/realrun.testutil.ts";
import {
  containerStarted,
  startProgram,
  type Program,
  type ProgramResult,
} from "../../internal/testkit/process.testutil.ts";
import {
  standInDocker,
  type Scenario,
  type StandInDocker,
} from "../../internal/testkit/docker.testutil.ts";

// hung is the Check container that never answers. Other Checks of the Run
// finish on their own.
const hung = "njsscan-c-0002";

// A Run under load takes up to ten times as long as on an idle machine; these
// bounds catch a Run that waits for something, not a slow machine.
const waitMs = 60_000;

interface Started {
  docker: StandInDocker;
  program: Program;
  tmp: string;
}

// startRun starts `test <typed-js-handlers>` as a child process. The scenario
// hangs the container named hung, besides what the test adds.
function startRun(t: TestContext, scenario: Scenario = {}): Started {
  const original = copyProject(t, "typed-js-handlers");
  const docker = standInDocker(t, {
    ...scenario,
    containers: [
      { match: { name: hung }, hang: true },
      ...(scenario.containers ?? []),
    ],
  });
  const tmp = tempDir(t);
  const program = startProgram(t, {
    args: ["test", original],
    env: standInEnv(t, docker, tmp),
    timeoutMs: 120_000,
  });
  return { docker, program, tmp };
}

// assertCancelledReport checks the Report of a Run that the first signal
// ended: its folder is the only line of stdout, it passes the report check
// tool and it says cancelled.
function assertCancelledReport(r: ProgramResult): string {
  const dir = r.stdout.trim();
  assert.ok(
    dir !== "" && !dir.includes("\n"),
    `stdout is the report folder only: ${JSON.stringify(r.stdout)}`,
  );
  assert.deepEqual(check(dir), []);
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as {
    run: { status: string; exit_code: number };
  };
  assertNoTrustedTextRepair(report, r.stderr);
  assert.equal(report.run.status, "cancelled");
  assert.equal(report.run.exit_code, 130);
  assert.ok(existsSync(join(dir, "report.md")));
  return dir;
}

// assertCleanedUp checks the record: the Run removed what it made, and the
// Snapshot copy on the host is gone.
function assertCleanedUp(s: Started): void {
  const made = s.docker.created();
  assert.ok(made.containers.length > 0, "the Run made no container");
  const lines = s.docker.lines();
  assert.ok(
    lines.some(
      (l) => l.startsWith(`rm --force --volumes `) && l.endsWith(hung),
    ),
    "the hung container was not removed",
  );
  assert.ok(
    lines.some((l) => l.startsWith("network rm ")),
    "the network was not removed",
  );
  s.docker.assertNothingLeft();
  assert.deepEqual(s.docker.removed().containers, made.containers);
  assert.deepEqual(readdirSync(s.tmp), [], "the Snapshot copy is left");
}

// Every Run is a process of its own with its own stand-in docker, so the
// tests of this file run side by side.
describe("the program as a process", { concurrency: 4 }, () => {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    test(`${sig} while a Check runs cancels the Run: exit 130, a cancelled Report, everything cleaned up`, async (t) => {
      const s = startRun(t);

      await s.program.signalWhen(
        sig,
        () => containerStarted(s.docker, hung),
        `the container ${hung} to start`,
        waitMs,
      );
      const r = await s.program.result;

      assert.equal(r.timedOut, false, r.stderr);
      assert.equal(r.code, 130, r.stderr);
      assert.equal(r.signal, null);
      assertCancelledReport(r);
      assert.match(r.stderr, /cancel/i);
      assertCleanedUp(s);
    });
  }

  // A closed stderr is noticed by the next progress line that fails to write,
  // so the other Checks must still have lines to write when the test closes
  // it: on a loaded machine the test may look only after they are all done. A
  // delay in every other container keeps them writing for a few seconds.
  const keepWriting: Scenario = { fallback: { delayMs: 250 } };

  // A reader that goes away (`js-prueffactory test . 2>&1 | head`) closes the
  // read end of stderr while a Check runs. The next progress line fails to
  // write. That counts as the first interrupt.
  test("a closed stderr while a Check runs cancels the Run: exit 130, a cancelled Report, everything cleaned up", async (t) => {
    const s = startRun(t, keepWriting);

    await s.program.waitFor(
      () => containerStarted(s.docker, hung) && s.program.stderr !== "",
      `the container ${hung} to start after a first progress line`,
      waitMs,
    );
    s.program.closeStderr();
    const r = await s.program.result;

    assert.equal(r.timedOut, false, r.stderr);
    assert.equal(r.code, 130, r.stderr);
    assert.equal(r.signal, null);
    assertCancelledReport(r);
    assertCleanedUp(s);
  });

  // A second interrupt of any kind is the hard stop: no Report, and still
  // everything removed.
  const hardStops = [
    { first: "SIGHUP", second: "SIGINT" },
    { first: "SIGTERM", second: "SIGHUP" },
    { first: "closed stderr", second: "SIGTERM" },
  ] as const;
  for (const { first, second } of hardStops) {
    test(`${second} after ${first === "closed stderr" ? "a closed stderr" : first} skips the Report and still removes everything`, async (t) => {
      // The first cleanup is slow, so that the second interrupt arrives while
      // the Run is still cancelling.
      const s = startRun(t, {
        ...(first === "closed stderr" ? keepWriting : {}),
        calls: [{ match: "network rm *", delayMs: 3000, slow: true }],
      });

      await s.program.waitFor(
        () => containerStarted(s.docker, hung) && s.program.stderr !== "",
        `the container ${hung} to start`,
        waitMs,
      );
      if (first === "closed stderr") {
        s.program.closeStderr();
      } else {
        s.program.signal(first);
      }
      await s.program.waitFor(
        () => s.docker.lines().some((l) => l.startsWith("network rm ")),
        "the cleanup of the first interrupt to remove the network",
        waitMs,
      );
      s.program.signal(second);
      const r = await s.program.result;

      assert.equal(r.timedOut, false, r.stderr);
      assert.equal(r.code, 130, r.stderr);
      assert.equal(r.stdout, "", "a Report was written");
      assertCleanedUp(s);
    });
  }

  // stdout is written once, at the end. A reader that is gone then changes
  // nothing: the Report is on disk and the exit code is the one the Run earned.
  test("a closed stdout at the end of a Run changes neither the Report nor the exit code", async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const run = async (closeStdout: boolean) => {
      const docker = standInDocker(t, {});
      const tmp = tempDir(t);
      const out = join(tempDir(t), "reports", "run");
      const program = startProgram(t, {
        args: ["test", original, "--output-dir", out],
        env: standInEnv(t, docker, tmp),
        timeoutMs: 120_000,
      });
      if (closeStdout) {
        program.closeStdout();
      }
      return { r: await program.result, out, tmp, docker };
    };

    const control = await run(false);
    const closed = await run(true);

    assert.equal(control.r.timedOut, false, control.r.stderr);
    assert.equal(closed.r.timedOut, false, closed.r.stderr);
    assert.notEqual(control.r.code, 130, control.r.stderr);
    assert.equal(closed.r.code, control.r.code, closed.r.stderr);
    assert.deepEqual(check(closed.out), []);
    const report = JSON.parse(
      readFileSync(join(closed.out, "report.json"), "utf8"),
    ) as { run: { exit_code: number } };
    assertNoTrustedTextRepair(report, closed.r.stderr);
    assert.equal(report.run.exit_code, control.r.code);
    assert.doesNotMatch(closed.r.stderr, /EPIPE|Error:/);
    assert.deepEqual(readdirSync(closed.tmp), []);
    closed.docker.assertNothingLeft();
  });

  test("a second SIGINT while the first is being handled is the hard stop: exit 130, no Report, cleaned up at once", async (t) => {
    // The first cleanup is slow: removing the network takes a few seconds, so
    // the second signal arrives while the Run is still cancelling.
    const s = startRun(t, {
      calls: [{ match: "network rm *", delayMs: 3000, slow: true }],
    });

    await s.program.signalWhen(
      "SIGINT",
      () => containerStarted(s.docker, hung),
      `the container ${hung} to start`,
      waitMs,
    );
    // Every cleanup lists the Run's containers first.
    const listings = (): number =>
      s.docker
        .lines()
        .filter((l) =>
          l.startsWith("ps --all --filter label=js-prueffactory.run-id="),
        ).length;
    await s.program.waitFor(
      () => s.docker.lines().some((l) => l.startsWith("network rm ")),
      "the cleanup of the first signal to remove the network",
      waitMs,
    );
    s.program.signal("SIGINT");
    const r = await s.program.result;

    assert.equal(r.timedOut, false, r.stderr);
    assert.equal(r.code, 130, r.stderr);
    assert.equal(r.stdout, "", "a Report was written");
    assert.match(r.stderr, /second interrupt: skipping the Report/);
    assert.ok(r.stderr.endsWith("js-prueffactory: interrupted\n"), r.stderr);
    // The hard stop cleans up once more, after the cleanup that was running.
    assert.ok(listings() >= 2, "the record shows one cleanup only");
    assertCleanedUp(s);
  });

  // ---- an interrupt before the Run started ----

  const earlyLine =
    "js-prueffactory: interrupted before the Run started, no Report was written\n";

  // startEarly starts a Run whose stand-in hangs on the first call that matches
  // hangOn, with the report folder at a place the test knows. The folder either
  // does not exist yet or exists empty (beforehand).
  function startEarly(
    t: TestContext,
    hangOn: string,
    beforehand: boolean,
  ): Started & { out: string } {
    const original = copyProject(t, "typed-js-handlers");
    const docker = standInDocker(t, { calls: [{ match: hangOn, hang: true }] });
    const tmp = tempDir(t);
    const out = join(tempDir(t), "reports", "run");
    if (beforehand) {
      mkdirSync(out, { recursive: true });
    }
    const program = startProgram(t, {
      args: ["test", original, "--output-dir", out],
      env: standInEnv(t, docker, tmp),
      timeoutMs: 120_000,
    });
    return { docker, program, tmp, out };
  }

  const early = [
    { when: "the Docker check", hangOn: "info *", call: "info" },
    { when: "the sweep", hangOn: "ps --all --filter *", call: "ps" },
  ] as const;

  for (const e of early) {
    for (const beforehand of [false, true]) {
      test(`SIGINT during ${e.when}${beforehand ? " into a folder that existed" : ""} exits 130 without a Report and leaves nothing behind`, async (t) => {
        const s = startEarly(t, e.hangOn, beforehand);

        await s.program.signalWhen(
          "SIGINT",
          () =>
            s.docker.calls().some((c) => c[0] === e.call) &&
            existsSync(join(s.out, ".js-prueffactory-run")),
          `the Run to hang in ${e.when} with its report folder claimed`,
          waitMs,
        );
        const r = await s.program.result;

        assert.equal(r.timedOut, false, r.stderr);
        assert.equal(r.code, 130, r.stderr);
        assert.equal(r.signal, null);
        assert.equal(r.stdout, "", "a Report was announced");
        assert.ok(r.stderr.endsWith(earlyLine), r.stderr);
        if (beforehand) {
          assert.deepEqual(readdirSync(s.out), [], "the folder holds a file");
        } else {
          assert.ok(!existsSync(s.out), "the folder the Run created is left");
        }
        assert.deepEqual(readdirSync(s.tmp), [], "a temporary folder is left");
        assert.deepEqual(s.docker.created(), {
          containers: [],
          networks: [],
          volumes: [],
        });
        s.docker.assertNothingLeft();
      });
    }
  }

  // The cancel kills the `docker create` of a Check that is still being created.
  // A real daemon can finish that create after the client is gone, and the
  // listing of the cleanup, which comes after every execution ended, may be
  // earlier than the end of the create: the container then stays. The stand-in
  // creates a container in one step, so that a test cannot show this; it needs a
  // stand-in create that lands after its client was killed.
  void test.todo(
    "no spec yet (spec 16, clean-end-on-every-path): a container that the daemon creates after the cancel killed its docker create is removed too",
  );

  // ---- the Node version guard ----

  // preload makes the program believe that it runs on another Node, and records
  // every module that Node resolves, so that a test sees what was loaded.
  function preload(
    t: TestContext,
    version: string,
  ): { file: string; log: string } {
    const dir = tempDir(t);
    const log = join(dir, "resolved.log");
    const file = join(dir, "old-node.mjs");
    writeFileSync(
      file,
      `import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} });
registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    appendFileSync(${JSON.stringify(log)}, r.url + "\\n");
    return r;
  },
});
`,
    );
    return { file, log };
  }

  test("the entry script on an older Node prints the same refusal as main and exits 3 before it loads anything else", async (t) => {
    const old = preload(t, "22.9.0");
    const program = startProgram(t, {
      args: ["help"],
      env: {},
      execArgv: ["--import", old.file],
      timeoutMs: 60_000,
    });
    const r = await program.result;

    const err = new LineHook();
    const wantCode = await main(
      ["help"],
      () => "",
      new LineHook(),
      err,
      new AbortController().signal,
      "22.9.0",
    );
    assert.equal(wantCode, 3);
    assert.equal(
      err.text,
      "js-prueffactory: needs Node 24 or newer, this is Node 22.9.0\n",
    );
    assert.equal(r.timedOut, false, r.stderr);
    assert.equal(r.code, 3);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, err.text);

    // Only the entry script and its guard were resolved: not main.ts, not the
    // CLI, nothing that an old Node could not parse.
    const resolved = readFileSync(old.log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => basename(l));
    assert.ok(resolved.includes("js-prueffactory.js"), resolved.join(" "));
    assert.deepEqual(
      resolved.filter((n) => n.endsWith(".ts")),
      [],
      "the program loaded TypeScript sources",
    );
  });

  test("the entry script on the running Node starts the program", async (t) => {
    const program = startProgram(t, {
      args: ["help"],
      env: {},
      timeoutMs: 60_000,
    });
    const r = await program.result;
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^usage:/m);
  });
});
