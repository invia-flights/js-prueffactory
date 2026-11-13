// Seam A with the stand-in docker of the test kit: a whole Run in a fast test,
// without a Docker daemon. The test states a scenario, calls standInRun and
// asserts on the Report, the exit code and the calls the Run made.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import { assertNoTrustedTextRepair } from "../testkit/trusted_text.testutil.ts";
import type { TrustedTextOptOut } from "../testkit/trusted_text.testutil.ts";
import {
  type Scenario,
  sharedCacheVolume,
  type StandInDocker,
  standInDocker,
} from "../testkit/docker.testutil.ts";
import { main } from "./cli.ts";
import { tempDir } from "./cli.testutil.ts";
import { LineHook, type Report } from "./realrun.testutil.ts";

/** StandInRun is the result of one Run against the stand-in docker. */
export interface StandInRun {
  code: number;
  stdout: string;
  stderr: string;
  /** tmp is the TMPDIR of the Run, where its Snapshot copy lived. */
  tmp: string;
  /** reportDir is the folder the Run printed; empty without a Report. */
  reportDir: string;
  runID: string;
  /** report is report.json, parsed; empty without a Report. */
  report: Report;
  /** docker is the stand-in the Run used, with the record of its calls. */
  docker: StandInDocker;
}

/** Options of standInRun. */
export interface StandInRunOptions extends TrustedTextOptOut {
  /** docker is a stand-in the test made itself; the scenario is then not used. */
  docker?: StandInDocker;
  signal?: AbortSignal;
  /** onStderrLine sees every progress line as it is written. */
  onStderrLine?: (line: string) => void;
  /** env replaces variables of the Run's environment. */
  env?: Record<string, string>;
  /** limits shortens the time limits of the Run, as main's last parameter. */
  limits?: Partial<Limits>;
}

/**
 * standInEnv is the environment of a Run against a stand-in: the stand-in's
 * folder is the whole PATH, and the variables that name a daemon point to a
 * place that does not exist, so a Run that reached for a real daemon would
 * fail.
 */
export function standInEnv(
  t: TestContext,
  docker: StandInDocker,
  tmp: string,
): Record<string, string> {
  return {
    PATH: docker.dir,
    TMPDIR: tmp,
    XDG_STATE_HOME: tempDir(t),
    DOCKER_HOST: "unix:///nonexistent/js-prueffactory-test/docker.sock",
    DOCKER_CONTEXT: "js-prueffactory-test-nonexistent",
    DOCKER_CONFIG: join(tmp, "no-docker-config"),
  };
}

/**
 * reasonOf is the reason text of a Check's execution in report.json: the
 * Report type of the helpers leaves it out, and a test that asserts on what
 * the user reads needs it.
 */
export function reasonOf(r: StandInRun, checkID: string): string {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { checks: { check_id: string; reason: string | null }[] };
  return raw.checks.find((c) => c.check_id === checkID)?.reason ?? "";
}

/** standInRun calls main with the stand-in docker as the only program on PATH. */
export async function standInRun(
  t: TestContext,
  args: string[],
  scenario: Scenario = {},
  options: StandInRunOptions = {},
): Promise<StandInRun> {
  const docker = options.docker ?? standInDocker(t, scenario);
  const tmp = tempDir(t);
  const env = { ...standInEnv(t, docker, tmp), ...options.env };
  const out = new LineHook();
  const err = new LineHook(options.onStderrLine);
  const code = await main(
    args,
    (name) => env[name] ?? "",
    out,
    err,
    options.signal ?? new AbortController().signal,
    undefined,
    options.limits,
  );
  const r: StandInRun = {
    code,
    stdout: out.text,
    stderr: err.text,
    tmp,
    reportDir: "",
    runID: "",
    report: {} as Report,
    docker,
  };
  const lines = out.text.replace(/\n$/, "").split("\n");
  if (lines.length === 1 && lines[0] !== "") {
    r.reportDir = lines[0] ?? "";
    r.runID = basename(r.reportDir);
    const file = join(r.reportDir, "report.json");
    if (existsSync(file)) {
      r.report = JSON.parse(readFileSync(file, "utf8")) as Report;
      if (options.allowTrustedTextRepair === undefined) {
        assertNoTrustedTextRepair(r.report, r.stderr);
      }
    }
  }
  return r;
}

/**
 * assertCleanedUp checks the end of every exit path: the Run asked the daemon
 * for what it owned and removed every container, network and volume it
 * created, apart from the shared cache volumes, and the Snapshot copy on the
 * host went too.
 */
export function assertCleanedUp(r: StandInRun): void {
  const created = r.docker.created();
  r.docker.assertNothingLeft();
  assert.deepEqual(readdirSync(r.tmp), [], "the Snapshot copy is left");
  const lines = r.docker.lines();
  assert.ok(
    lines.some((l) => l.startsWith("network ls --filter label=")),
    "the cleanup did not look for networks",
  );
  assert.ok(
    lines.some((l) =>
      l.startsWith("volume ls --filter label=js-prueffactory.run-id="),
    ),
    "the cleanup did not look for volumes",
  );
  // The shared cache volumes outlive the Run by design.
  const ownVolumes = (names: string[]): string[] =>
    names.filter((v) => !sharedCacheVolume.test(v));
  const removed = r.docker.removed();
  assert.deepEqual(ownVolumes(removed.volumes), ownVolumes(created.volumes));
  assert.deepEqual(removed.containers, created.containers);
  assert.deepEqual(removed.networks, created.networks);
}
