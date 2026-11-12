import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { interruptedRun } from "./interrupts.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a cleanup call that fails is named on
// stderr, and when the tool exits with resources left, the last lines of
// stderr list them and give the command that removes them by the Run's label.
// The words of the daemon's own error never go into these lines: they could
// carry text of the project.

// A few Checks of typed-js-handlers: a clean Run, exit code 0.
const someChecks = ["--only", "syntax.parse,security.secrets,lint.correctness"];

// The daemon refuses to remove the container that holds the toolset volume and
// the Run's network. The text of its answer is a canary for "no daemon text".
const canary = "canary-text-of-the-daemon";
const refusals: Scenario["calls"] = [
  {
    match: "rm --force --volumes *toolset-hold",
    exit: 1,
    stderr: `Error response from daemon: ${canary} (container)\n`,
  },
  {
    match: "network rm *-net",
    exit: 1,
    stderr: `Error response from daemon: ${canary} (network)\n`,
  },
];

function runOf(r: StandInRun): string {
  const m = /run (\S+) started on /.exec(r.stderr);
  assert.ok(m?.[1] !== undefined, `no run ID in stderr:\n${r.stderr}`);
  return m[1];
}

function lastLines(r: StandInRun, n: number): string[] {
  return r.stderr.trimEnd().split("\n").slice(-n);
}

// withoutTime drops the timestamp that every progress line starts with.
function withoutTime(line: string): string {
  return line.replace(/^\S+ /, "");
}

function assertLeftoversListed(r: StandInRun): void {
  const id = runOf(r);
  const lines = r.stderr.split("\n").map(withoutTime);

  // One warning per failed call, with the name the tool built.
  const warnings = (re: RegExp): number =>
    lines.filter((l) => re.test(l)).length;
  assert.equal(
    warnings(
      new RegExp(
        `^warning: could not remove container jspf-${id}-toolset-hold$`,
      ),
    ),
    1,
    r.stderr,
  );
  assert.equal(
    warnings(new RegExp(`^warning: could not remove network jspf-${id}-net$`)),
    1,
    r.stderr,
  );

  // The last lines: the list and the command that removes everything.
  const last = lastLines(r, 5).map(withoutTime);
  assert.deepEqual(last, [
    "warning: Docker resources of this Run are left behind:",
    `  container jspf-${id}-toolset-hold`,
    `  network jspf-${id}-net`,
    "remove everything with the Run's label with:",
    `  docker rm --force --volumes $(docker ps --all --quiet --filter label=js-prueffactory.run-id=${id}); ` +
      `docker network rm $(docker network ls --quiet --filter label=js-prueffactory.run-id=${id})`,
  ]);

  // No text of the daemon's answer, which could carry text of the project.
  assert.doesNotMatch(r.stderr, new RegExp(canary));
}

test("a container and a network that cannot be removed are named, and the last lines of stderr list them with the command that removes them by label", async (t) => {
  const r = await standInRun(
    t,
    ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
    { calls: refusals },
  );

  // The exit code is the one the Run earned.
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.reportDir !== "", "no Report was written");
  assertLeftoversListed(r);
});

test("a cleanup that removes everything prints no warning and no list", async (t) => {
  const r = await standInRun(t, [
    "test",
    copyProject(t, "typed-js-handlers"),
    ...someChecks,
  ]);

  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /could not (remove|stop|list)/);
  assert.doesNotMatch(r.stderr, /left behind|remove everything/);
  const last = lastLines(r, 1).map(withoutTime);
  assert.match(last[0] ?? "", /^report written to /);
});

test("a cancelled Run lists what its cleanup could not remove in the same way", async (t: TestContext) => {
  const r = await interruptedRun(
    t,
    ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
    {
      daemon: { cpus: 2 },
      containers: [{ match: { cmd: "/jspf/syntax-parse.js" }, hang: true }],
      calls: refusals,
    },
    /-syntax-/,
  );

  assert.equal(r.code, 130, r.stderr);
  assertLeftoversListed(r);
});

test("resources the cleanup cannot list are named as unknown, with the same command", async (t) => {
  const r = await standInRun(
    t,
    ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
    {
      calls: [
        {
          match: "network ls --quiet --filter label=js-prueffactory.run-id=*",
          exit: 1,
          stderr: `Error response from daemon: ${canary}\n`,
        },
      ],
    },
  );

  assert.equal(r.code, 0, r.stderr);
  const id = runOf(r);
  const lines = r.stderr.split("\n").map(withoutTime);
  assert.equal(
    lines.filter(
      (l) => l === "warning: could not list the networks of this Run",
    ).length,
    1,
    r.stderr,
  );
  assert.deepEqual(lastLines(r, 4).map(withoutTime), [
    "warning: Docker resources of this Run are left behind:",
    "  the networks of this Run could not be listed; some of them may be left",
    "remove everything with the Run's label with:",
    `  docker network rm $(docker network ls --quiet --filter label=js-prueffactory.run-id=${id})`,
  ]);
  assert.doesNotMatch(r.stderr, new RegExp(canary));
});

test("every failed removal call prints one warning, a container's right after its run included", async (t) => {
  const r = await standInRun(
    t,
    ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
    {
      calls: [
        {
          match: "rm --force --volumes *-syntax-c-0002",
          exit: 1,
          stderr: `Error response from daemon: ${canary}\n`,
        },
      ],
    },
  );

  assert.equal(r.code, 0, r.stderr);
  const id = runOf(r);
  const name = `jspf-${id}-syntax-c-0002`;
  // The Run asks twice: when the container's run ends, and in the final cleanup.
  const failedCalls = r.docker
    .lines()
    .filter((l) => l === `rm --force --volumes ${name}`).length;
  assert.equal(failedCalls, 2);
  const warned = r.stderr
    .split("\n")
    .map(withoutTime)
    .filter((l) => l === `warning: could not remove container ${name}`).length;
  assert.equal(warned, failedCalls, r.stderr);
  // The container still holds the Run's network and its snapshot volume, so
  // the daemon keeps those too.
  const filter = `label=js-prueffactory.run-id=${id}`;
  assert.deepEqual(lastLines(r, 6).map(withoutTime), [
    "warning: Docker resources of this Run are left behind:",
    `  container ${name}`,
    `  network jspf-${id}-net`,
    `  volume jspf-${id}-snapshot`,
    "remove everything with the Run's label with:",
    `  docker rm --force --volumes $(docker ps --all --quiet --filter ${filter}); ` +
      `docker network rm $(docker network ls --quiet --filter ${filter}); ` +
      `docker volume rm --force $(docker volume ls --quiet --filter ${filter})`,
  ]);
});
