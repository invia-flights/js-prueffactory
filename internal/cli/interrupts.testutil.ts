// Interrupts for a Run against the stand-in docker: the test reads the record
// of the stand-in and sends the interrupt the moment the Run has reached the
// call it is about, so that the interrupt always arrives at the same place.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import {
  type Scenario,
  standInDocker,
  type StandInDocker,
} from "../testkit/docker.testutil.ts";
import { withInterrupts, type Interrupts } from "./interrupt.ts";
import { runIDFromProgress } from "./realrun.testutil.ts";
import {
  standInRun,
  type StandInRun,
  type StandInRunOptions,
} from "./standin_run.testutil.ts";

/**
 * onCall runs fn once, the moment a call in the stand-in's record satisfies
 * `when`. It watches until the test ends.
 */
export function onCall(
  t: TestContext,
  docker: StandInDocker,
  when: (line: string) => boolean,
  fn: () => void,
): void {
  const timer = setInterval(() => {
    if (docker.lines().some(when)) {
      clearInterval(timer);
      fn();
    }
  }, 10);
  t.after(() => {
    clearInterval(timer);
  });
}

/**
 * interruptWhen is the Run's interrupt switch; the first interrupt comes the
 * moment a call in the record satisfies `when`.
 */
export function interruptWhen(
  t: TestContext,
  docker: StandInDocker,
  when: (line: string) => boolean,
): Interrupts {
  const i = withInterrupts();
  t.after(() => {
    i.stop();
  });
  onCall(t, docker, when, () => {
    i.interrupt();
  });
  return i;
}

/** started matches the call that starts a container whose call names `name`. */
export const started =
  (name: RegExp) =>
  (line: string): boolean =>
    line.startsWith("start --attach ") && name.test(line);

/**
 * interruptedRun is a Run that gets its first interrupt when it has started
 * the container that the pattern names, which the scenario lets hang.
 */
export async function interruptedRun(
  t: TestContext,
  args: string[],
  scenario: Scenario,
  startedWhen: RegExp,
  options: StandInRunOptions = {},
): Promise<StandInRun> {
  const docker = standInDocker(t, scenario);
  const i = interruptWhen(t, docker, started(startedWhen));
  return standInRun(t, args, scenario, {
    ...options,
    docker,
    signal: i.signal,
  });
}

/** HardStoppedRun is a Run that got a second interrupt, and what it did then. */
export interface HardStoppedRun {
  r: StandInRun;
  /** mark is the length of the record when the second interrupt came. */
  mark: number;
}

/**
 * hardStoppedRun interrupts a Run twice: the first time when it has started
 * the container that hangs, the second while the cleanup that the first one
 * starts is in progress. The cleanup is slow in this scenario (the removal of
 * a network takes half a second), so that the second interrupt always arrives
 * while it runs. The scenario's hanging container and the arguments are the
 * test's; `args` gets no output folder of its own.
 */
export async function hardStoppedRun(
  t: TestContext,
  args: string[],
  scenario: Scenario,
  startedWhen: RegExp,
): Promise<HardStoppedRun> {
  const withSlowCleanup: Scenario = {
    ...scenario,
    calls: [
      { match: "network rm *", slow: true, delayMs: 500 },
      ...(scenario.calls ?? []),
    ],
  };
  const docker = standInDocker(t, withSlowCleanup);
  const i = interruptWhen(t, docker, started(startedWhen));
  let mark = -1;
  onCall(
    t,
    docker,
    (l) => l.startsWith("network rm "),
    () => {
      mark = docker.lines().length;
      i.interrupt();
    },
  );
  const r = await standInRun(t, args, withSlowCleanup, {
    docker,
    signal: i.signal,
    limits: { hardStopGraceMs: 5_000 },
  });
  return { r, mark };
}

/**
 * assertHardStopSweep fails unless the hard stop cleaned up on its own account:
 * after the second interrupt (`mark` calls into the record) the Run asked the
 * daemon again for the containers that carry its run ID.
 */
export function assertHardStopSweep(h: HardStoppedRun): void {
  assert.ok(h.mark >= 0, "the first cleanup never reached the network");
  const runID = runIDFromProgress(h.r.stderr);
  assert.ok(
    h.r.docker
      .lines()
      .slice(h.mark)
      .some((l) =>
        l.startsWith(
          `ps --all --quiet --filter label=js-prueffactory.run-id=${runID} `,
        ),
      ),
    "the hard stop did not look for the Run's containers",
  );
}
