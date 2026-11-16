import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { describe, test } from "node:test";

import {
  LabelDeadline,
  LabelHost,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
} from "../docker/driver.ts";
import { ownProcessStart, processNamespace } from "../docker/procid.ts";
import {
  standInDocker,
  type StandInDocker,
} from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { formatRFC3339 } from "../gocompat/time.ts";

// Seam A with the stand-in docker: what the sweep at the start of a Run leaves
// alone and what it removes. The stand-in holds resources that an earlier Run
// left, with the labels the test states; the record of the calls shows which
// of them the Run asked to remove.

const hour = 3_600_000;
const kinds = ["container", "network", "volume"] as const;
const args = (t: Parameters<typeof copyProject>[0]): string[] => [
  "test",
  copyProject(t, "typed-js-handlers"),
  "--only",
  "syntax.parse",
];

// Owner is what the labels of one planted resource say about its Run.
interface Owner {
  host: string;
  pid: number;
  /** start is the process start time; undefined plants a build without it. */
  start: string | undefined;
  namespace: string | undefined;
  deadline: Date;
}

// me is this test process as a live Run on this machine labels itself.
function me(deadline: Date): Owner {
  const start = ownProcessStart();
  assert.notEqual(
    start,
    undefined,
    "the start time of this process is unknown",
  );
  return {
    host: hostname(),
    pid: process.pid,
    start,
    namespace: processNamespace(),
    deadline,
  };
}

// deadPid is the number of a process that has ended.
function deadPid(): number {
  const r = spawnSync("true");
  assert.ok(r.pid > 0);
  return r.pid;
}

// plantAll plants one resource of every kind for the Run, labelled as the
// Owner says, and returns their names.
function plantAll(docker: StandInDocker, runID: string, o: Owner): string[] {
  const labels: Record<string, string> = {
    [LabelRunID]: runID,
    [LabelHost]: o.host,
    [LabelPID]: String(o.pid),
    [LabelDeadline]: formatRFC3339(o.deadline),
  };
  if (o.start !== undefined) {
    labels[LabelPIDStart] = o.start;
  }
  if (o.namespace !== undefined) {
    labels[LabelPIDNamespace] = o.namespace;
  }
  return kinds.map((kind) => {
    const name = `jspf-${runID}-${kind}`;
    docker.plant(kind, name, labels);
    return name;
  });
}

interface Case {
  /** name is part of the Run's ID and says what the case is. */
  name: string;
  owner: Owner;
  /** removed says whether the sweep of the next Run takes the resources. */
  removed: boolean;
}

function cases(): Case[] {
  const past = new Date(Date.now() - hour);
  const future = new Date(Date.now() + hour);
  const dead = deadPid();
  const elsewhere = (o: Owner): Owner => ({ ...o, host: "another-host" });
  const otherNamespace = (o: Owner): Owner => ({
    ...o,
    namespace: "pid:[4026539999]",
  });
  const withoutStart = (o: Owner): Owner => ({ ...o, start: undefined });
  const gone = (deadline: Date): Owner => ({ ...me(deadline), pid: dead });
  const reused = (deadline: Date): Owner => ({ ...me(deadline), start: "1" });
  return [
    // The same machine and namespace: the process decides.
    { name: "live-past", owner: me(past), removed: false },
    { name: "live-future", owner: me(future), removed: false },
    { name: "gone-future", owner: gone(future), removed: true },
    { name: "gone-past", owner: gone(past), removed: true },
    { name: "reused-future", owner: reused(future), removed: true },
    { name: "reused-past", owner: reused(past), removed: true },
    // Another host or namespace: a process number means something else
    // there, so the deadline decides, whether the number runs here or not.
    { name: "away-live-past", owner: elsewhere(me(past)), removed: true },
    { name: "away-live-future", owner: elsewhere(me(future)), removed: false },
    {
      name: "away-gone-future",
      owner: elsewhere(gone(future)),
      removed: false,
    },
    { name: "ns-live-past", owner: otherNamespace(me(past)), removed: true },
    {
      name: "ns-gone-future",
      owner: otherNamespace(gone(future)),
      removed: false,
    },
    // A Run of an older build did not label the start time: deadline only.
    { name: "old-live-past", owner: withoutStart(me(past)), removed: true },
    {
      name: "old-gone-future",
      owner: withoutStart(gone(future)),
      removed: false,
    },
  ];
}

// removalCalls are the calls that ask the daemon to remove something.
function removalCalls(docker: StandInDocker): string[] {
  return docker.lines().filter((l) => /(^|\s)rm\s/.test(l));
}

describe("the sweep at the start of a Run", () => {
  test("takes the resources of a dead Run or of one past its deadline whose process is not known to run, and nothing else", async (t) => {
    const docker = standInDocker(t);
    const all = cases().map((c) => ({
      ...c,
      planted: plantAll(docker, `20250101T000000Z-${c.name}`, c.owner),
    }));

    const r = await standInRun(t, args(t), {}, { docker });

    assert.equal(r.code, 0, r.stderr);
    const left = docker.left();
    const still = [...left.containers, ...left.networks, ...left.volumes];
    const wrong = all.filter((c) =>
      c.removed
        ? c.planted.some((p) => still.includes(p))
        : c.planted.some((p) => !still.includes(p)),
    );
    assert.deepEqual(
      wrong.map((c) => c.name),
      [],
      "cases whose resources were judged wrongly",
    );
    // What stays was not even asked about: no removal call names it.
    const calls = removalCalls(docker);
    for (const c of all.filter((c) => !c.removed)) {
      assert.deepEqual(
        calls.filter((l) => l.includes(`Z-${c.name}-`)),
        [],
        c.name,
      );
    }
  });
});

describe("the labels of a Run's resources", () => {
  test("name the process start time on every resource and, on Linux, the process namespace", async (t) => {
    const r = await standInRun(t, args(t));

    assert.equal(r.code, 0, r.stderr);
    const creates = r.docker
      .calls()
      .filter(
        (c) =>
          c[0] === "create" ||
          (c[0] === "network" && c[1] === "create") ||
          (c[0] === "volume" && c[1] === "create"),
      )
      .filter((c) => c.some((a) => a.startsWith(`${LabelRunID}=`)));
    // At least a container, a network and a volume of the Run.
    assert.ok(creates.length >= 3, `only ${String(creates.length)} creates`);
    const start = `${LabelPIDStart}=${ownProcessStart() ?? "unknown"}`;
    const namespace = processNamespace();
    for (const c of creates) {
      assert.ok(c.includes(start), `${c.join(" ")}: no ${start}`);
      const ns = c.filter((a) => a.startsWith(`${LabelPIDNamespace}=`));
      assert.deepEqual(
        ns,
        namespace === undefined ? [] : [`${LabelPIDNamespace}=${namespace}`],
        c.join(" "),
      );
    }
  });
});
