import assert from "node:assert/strict";
import { test } from "node:test";

import { standInDocker } from "../testkit/docker.testutil.ts";
import { never } from "./docker.testutil.ts";
import { Driver, type ProcessView } from "./driver.ts";
import { goneAlready } from "./sweep.ts";

// The processes of the sweep's machine in these tests: process 77 does not
// run, every other process started at "100".
const processes: ProcessView = {
  namespace: "ns",
  look: (pid) =>
    pid === 77 ? { running: false } : { running: true, start: "100" },
};

// One abandoned resource of this Run and one of another Run per kind, then
// the resources whose labels are unreadable or still alive.
function listing(id: string): string {
  // id | run id | host | pid | deadline | pid start | namespace
  const past = "2020-01-01T00:00:00Z";
  const future = "2999-01-01T00:00:00Z";
  return [
    `${id}-own|RUN-SELF|h|1|${past}|100|ns`,
    `${id}-other|RUN-OTHER|h|1|${past}|99|ns`,
    // Past its deadline, but its process runs here.
    `${id}-alive|RUN-ALIVE|h|1|${past}|100|ns`,
    `${id}-deadpid|RUN-DEAD|h|77|${future}|100|ns`,
    // The number runs, but it is another process.
    `${id}-reused|RUN-REUSED|h|1|${future}|99|ns`,
    // Another host or namespace: judged by the deadline only.
    `${id}-elsewhere|RUN-AWAY|other-host|77|${future}|100|ns`,
    `${id}-elsewhere-late|RUN-AWAY2|other-host|1|${past}|100|ns`,
    `${id}-other-ns|RUN-NS|h|77|${future}|100|other-ns`,
    // An older build labelled no start time: judged by the deadline only.
    `${id}-old|RUN-OLD|h|77|${future}||`,
    `${id}-unreadable|RUN-X|h|not-a-pid|yesterday||`,
    `${id}-short|RUN-X|h|1`,
  ]
    .map((l) => l + "\n")
    .join("");
}

// The sweep must never remove what belongs to the Run that sweeps, even when
// its labels say it is abandoned. This is tested against a fake docker CLI, so
// no other process sharing a real daemon can interfere.
test("the sweep spares the resources of its own Run", async (t) => {
  const rec = standInDocker(t, {
    calls: [
      { match: "ps --all*", stdout: listing("c") },
      { match: "network ls*", stdout: listing("n") },
      { match: "volume ls*", stdout: listing("v") },
      // The listed resources are the test's, not the stand-in's: every
      // removal of them works.
      { match: "rm --force --volumes*" },
      { match: "network rm*" },
      { match: "volume rm*" },
    ],
  });
  const d = new Driver(rec.exe, undefined).withScope({
    runID: "RUN-SELF",
    host: "h",
    pid: 42,
    deadline: new Date(Date.now() + 3_600_000),
  });

  const { removed, error } = await d.sweepLeftovers(
    never,
    new Date(),
    "h",
    processes,
  );

  assert.equal(error, undefined);
  // Whose process is known to be dead, in the order of the listing.
  const doomed = ["other", "deadpid", "reused", "elsewhere-late"];
  assert.deepEqual(
    removed,
    ["c", "n", "v"].flatMap((k) => doomed.map((d) => `${k}-${d}`)),
  );
  const removals = rec.lines().filter((l) => l.includes("rm "));
  assert.deepEqual(removals, [
    ...doomed.map((d) => `rm --force --volumes c-${d}`),
    ...doomed.map((d) => `network rm n-${d}`),
    ...doomed.map((d) => `volume rm --force v-${d}`),
  ]);
});

test("a sweep that cannot remove one leftover still removes the rest and says why", async (t) => {
  const rec = standInDocker(t, {
    calls: [
      {
        match: "ps --all*",
        stdout:
          "c1|R1|h|1|2020-01-01T00:00:00Z||\nc2|R2|h|1|2020-01-01T00:00:00Z||\nc3|R3|h|1|2020-01-01T00:00:00Z||\n",
      },
      {
        match: "rm --force --volumes c1",
        exit: 1,
        stderr: "Error response from daemon: No such container: c1\n",
      },
      {
        match: "rm --force --volumes c2",
        exit: 1,
        stderr: "Error response from daemon: cannot remove c2: device busy\n",
      },
    ],
  });
  const d = new Driver(rec.exe, undefined).withScope({
    runID: "SELF",
    host: "h",
    pid: 1,
    deadline: new Date(),
  });
  const { removed, error } = await d.sweepLeftovers(never, new Date(), "h");
  assert.deepEqual(removed, ["c3"]);
  assert.equal(
    error?.message,
    "removing leftover container c2: removing the container failed (exit 1): Error response from daemon: cannot remove c2: device busy",
  );
});

test("a removal that only finds the resource gone counts as done", () => {
  for (const m of [
    "removing the network failed (exit 1): Error response from daemon: network abc not found",
    "removing the volume failed (exit 1): Error response from daemon: get abc: No such volume: abc",
    "removing the container failed (exit 1): Error response from daemon: No such container: abc",
  ]) {
    assert.equal(goneAlready(new Error(m)), true, m);
  }
  for (const m of [
    "removing the network failed (exit 1): Error response from daemon: network abc has active endpoints",
    "removing the volume failed (exit 1): Error response from daemon: remove abc: volume is in use",
  ]) {
    assert.equal(goneAlready(new Error(m)), false, m);
  }
});
