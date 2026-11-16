import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";

import { Driver } from "../docker/driver.ts";
import { appendAll } from "../gocompat/append.ts";
import { withoutSwapAndLogLimits } from "../docker/limits.testutil.ts";
import { limitsOf } from "../limits/limits.ts";
import { Helm } from "../toolset/helm.ts";
import { version } from "../toolset/all.ts";
import { helmInstallScript } from "../toolset/install_recipe.ts";
import { hostname } from "node:os";

import {
  LabelDeadline,
  LabelHost,
  LabelLock,
  LabelLockTaken,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
} from "../docker/driver.ts";
import { ownProcessStart, processNamespace } from "../docker/procid.ts";
import {
  type CallAnswer,
  type ContainerAnswer,
  standInDocker,
  type StandInDocker,
} from "../testkit/docker.testutil.ts";
import {
  cleanOtherVersions,
  ensure,
  lockName,
  toolsetVolumeName,
} from "./toolvolume.ts";
import { formatRFC3339 } from "../gocompat/time.ts";

interface OracleCase {
  name: string;
  error: string;
  logs: string[];
  calls: string[][] | null;
}

const oracle = JSON.parse(
  readFileSync(new URL("testdata/go-oracle.json", import.meta.url), "utf8"),
) as { cases: OracleCase[]; helmScript: string; volumeName: string };

const never = new AbortController().signal;

// The Go recording ran Ensure and CleanOtherVersions against a fake docker
// CLI that recorded every call and answered just enough. The replay runs them
// against the stand-in docker of the test kit with the same answers: a replay
// states which toolset volumes exist and how the probe and the install
// container end.
interface Replay {
  /** volumes are the toolset volumes of the daemon before the call. */
  volumes: string[];
  containers?: ContainerAnswer[];
  calls?: CallAnswer[];
}

// The probe finds the volume filled only after an install filled it.
const probeAfterInstall: ContainerAnswer = {
  match: { name: "toolset-probe" },
  filledOnly: true,
  exit: 1,
};
// A volume that is in use cannot be removed, as Docker says it.
const busyVolume: CallAnswer = {
  match: "volume rm *busy*",
  exit: 1,
  stderr: "Error response from daemon: remove x: volume is in use\n",
};

interface Fake {
  d: Driver;
  docker: StandInDocker;
  calls(): string[][];
}

const toolsetLabels = { "js-prueffactory.cache": "toolset" };

function fake(t: TestContext, replay: Replay): Fake {
  const docker = standInDocker(t, {
    containers: replay.containers ?? [],
    calls: replay.calls ?? [],
  });
  for (const v of replay.volumes) {
    docker.plant("volume", v, toolsetLabels);
  }
  const d = new Driver(docker.exe, undefined).withScope({
    runID: "RUN",
    host: "h",
    pid: 1,
    deadline: new Date(0),
  });
  return { d, docker, calls: () => docker.calls() };
}

const others = [
  "jspf-toolset-vold",
  "jspf-toolset-vbusy",
  "someone-elses-volume",
];

const replays: Record<
  string,
  [replay: Replay, f: (f: Fake, logf: (s: string) => void) => Promise<void>]
> = {
  "ensure installs": [
    {
      volumes: others,
      containers: [
        probeAfterInstall,
        { match: { name: "toolset-install" }, fills: true },
      ],
      calls: [busyVolume],
    },
    ensureCase("VNOW"),
  ],
  "ensure reuses": [
    {
      volumes: others,
      containers: [{ match: { name: "toolset-probe" }, exit: 0 }],
      calls: [busyVolume],
    },
    ensureCase("VNOW"),
  ],
  "ensure install fails": [
    {
      volumes: [],
      containers: [
        probeAfterInstall,
        {
          match: { name: "toolset-install" },
          exit: 1,
          stderr:
            "line one\nline two\nnpm error code E401\nnpm error 401 Unauthorized\n",
        },
      ],
    },
    ensureCase("VNOW"),
  ],
  "ensure gives up on a volume that never gets its labels": [
    {
      volumes: [],
      // A daemon that reports no label for the volume it just created.
      calls: [{ match: "volume inspect *unlabelled*", stdout: "\n" }],
    },
    ensureCase("unlabelled"),
  ],
  "clean other versions": [
    {
      volumes: [...others, "jspf-toolset-VNOW"],
      calls: [busyVolume],
    },
    async (f, logf) => {
      await cleanOtherVersions(never, {
        docker: f.d,
        version: "VNOW",
        image: "node@sha256:img",
        logf,
      });
    },
  ],
};

function ensureCase(
  v: string,
): (f: Fake, logf: (s: string) => void) => Promise<void> {
  return async (f, logf) => {
    const vol = await ensure(never, {
      docker: f.d,
      version: v,
      image: "node@sha256:img",
      logf,
    });
    logf(`result: ${vol.name} installed=${String(vol.installed)}`);
  };
}

// The removals of other versions follow the listing of `volume ls`. The
// recorded fake listed its volumes in the order of its VOLUMES variable and
// the stand-in lists them by name, so a run of `volume rm` calls is compared
// in the order of the names; every other call is compared in its place.
function sortedRemovals(calls: string[][]): string[][] {
  const out: string[][] = [];
  let run: string[][] = [];
  const flush = (): void => {
    run.sort((a, b) => (a[2] ?? "").localeCompare(b[2] ?? ""));
    appendAll(out, run);
    run = [];
  };
  for (const c of calls) {
    if (c[0] === "volume" && c[1] === "rm") {
      run.push(c);
    } else {
      flush();
      out.push(c);
    }
  }
  flush();
  return out;
}

// Ensure and CleanOtherVersions call the docker CLI with the Go build's
// arguments in the Go build's order, and log and fail with its words, so a
// Run of either build fills, finds, holds and removes the same volumes.
for (const want of oracle.cases) {
  test(`Go parity: ${want.name}`, async (t) => {
    const replay = replays[want.name];
    assert.ok(replay, `no replay for ${want.name}`);
    const [scenario, run] = replay;
    const f = fake(t, scenario);
    const logs: string[] = [];
    const logf = (s: string): void => {
      logs.push(s);
    };
    let error = "";
    try {
      await run(f, logf);
    } catch (err) {
      error = (err as Error).message;
    }
    assert.equal(error, want.error);
    // The lock is a container of the daemon now (spec 16, ticket 17; finding
    // D5): its first progress line names the lock and no longer a folder, and
    // its calls are new. The test states both itself, below and in the tests
    // of the lock, and keeps comparing every other line and every other call.
    const waiting = (l: string): boolean =>
      l.startsWith("waiting for the toolset lock");
    assert.deepEqual(
      logs.filter((l) => !waiting(l)),
      want.logs.filter((l) => !waiting(l)),
    );
    if (want.logs.some(waiting)) {
      const lockLogs = logs.filter(waiting);
      assert.equal(lockLogs.length, 1);
      assert.ok(
        lockLogs[0]?.startsWith(
          "waiting for the toolset lock jspf-lock-toolset-",
        ),
        String(lockLogs),
      );
    }
    const lockCall = (c: string[]): boolean =>
      c[0] === "image" ||
      (c[0] === "create" && (c[2] ?? "").startsWith("jspf-lock-toolset-")) ||
      (c[0] === "rm" && (c.at(-1) ?? "").startsWith("jspf-lock-toolset-"));
    const calls = f.calls();
    assert.deepEqual(
      sortedRemovals(calls.filter((c) => !lockCall(c))).map(
        withoutSwapAndLogLimits,
      ),
      sortedRemovals(want.calls ?? []),
    );
    // Every lock that was taken was given up again, whatever the install did.
    const taken = calls.filter((c) => c[0] === "create" && lockCall(c));
    const given = calls.filter((c) => c[0] === "rm" && lockCall(c));
    assert.deepEqual(
      given.map((c) => c.at(-1)).sort(),
      taken.map((c) => c[2]).sort(),
    );
  });
}

// A bump of the Helm pin or of any table entry changes the pinned values, so
// they are not compared with the Go build's (spec 23, finding D13). Each test
// states the pinned values itself and keeps comparing the rest with the Go
// build's script and volume name.
test("Go parity: the Helm install script, apart from the pinned downloads", () => {
  const script = helmInstallScript(Helm);
  const mask = (s: string): string =>
    s
      .replace(/URL='[^']*'/g, "URL='<url>'")
      .replace(/SUM='[0-9a-f]{64}'/g, "SUM='<sum>'");
  assert.equal(mask(script), mask(oracle.helmScript));
  assert.equal(Helm.downloads.size, 2, "the Helm architectures");
  for (const [arch, d] of Helm.downloads) {
    assert.ok(
      script.includes(`ARCH='${arch}'; URL='${d.url}'; SUM='${d.sha256}';;`),
      `the script does not install the pinned download for ${arch}`,
    );
    assert.match(d.url, /^https:\/\/\S+$/);
    assert.match(d.sha256, /^[0-9a-f]{64}$/);
  }
});

test("Go parity: the toolset volume is named for the toolset version, as the Go build's is", () => {
  const v = version();
  assert.match(v, /^[0-9a-f]{12}$/);
  assert.equal(toolsetVolumeName(v), "jspf-toolset-" + v);
  assert.equal(
    toolsetVolumeName(v).replace(v, "<version>"),
    oracle.volumeName.replace(/[0-9a-f]{12}$/, "<version>"),
  );
});

// Spec: the Run removes the toolset volumes of other toolset versions at its
// start, not only when a Check that uses the toolset is about to run.
test("other toolset versions are removed at start but never the current one", async (t) => {
  const docker = standInDocker(t, { calls: [busyVolume] });
  const d = new Driver(docker.exe, undefined).withScope({
    runID: "r",
    host: "h",
    pid: 1,
    deadline: new Date(Date.now() + 3_600_000),
  });
  for (const v of ["v-now", "v-old", "v-busy"]) {
    docker.plant("volume", toolsetVolumeName(v), toolsetLabels);
  }
  // Another tool's volume with the toolset label is no toolset volume.
  docker.plant("volume", "someone-elses-volume", toolsetLabels);

  await cleanOtherVersions(never, {
    docker: d,
    version: "v-now",
    image: "node@sha256:img",
  });

  const got = docker
    .lines()
    .filter((l) => l.startsWith("volume rm "))
    .join("\n");
  assert.ok(got.includes("volume rm " + toolsetVolumeName("v-old")), got);
  assert.ok(!got.includes(toolsetVolumeName("v-now")), got);
  assert.ok(!got.includes("someone-elses-volume"), got);
  // The volume that is in use stays, as the old one goes.
  assert.deepEqual(
    docker.left().volumes.sort(),
    [
      "someone-elses-volume",
      toolsetVolumeName("v-busy"),
      toolsetVolumeName("v-now"),
    ].sort(),
  );
});

// Another Run may be filling the volume of another version right now, under
// the lock of that version. The start waits a few seconds for it and does not
// remove that volume then, while it removes the volumes it can lock.
test("the cleanup at start leaves the volume of a version whose lock another Run holds", async (t) => {
  const docker = standInDocker(t);
  const d = new Driver(docker.exe, undefined).withScope({
    runID: "20250101T000001Z-me",
    host: hostname(),
    pid: process.pid,
    deadline: new Date(Date.now() + 3_600_000),
  });
  const labels = { "js-prueffactory.cache": "toolset" };
  docker.plant("volume", toolsetVolumeName("v-busy"), labels);
  docker.plant("volume", toolsetVolumeName("v-old"), labels);
  // A live Run on this machine holds the lock of v-busy.
  const holder: Record<string, string> = {
    [LabelRunID]: "20250101T000000Z-holder",
    [LabelHost]: hostname(),
    [LabelPID]: String(process.pid),
    [LabelDeadline]: formatRFC3339(new Date(Date.now() + 3_600_000)),
    [LabelLock]: lockName("v-busy"),
    [LabelLockTaken]: formatRFC3339(new Date()),
  };
  const start = ownProcessStart();
  if (start !== undefined) {
    holder[LabelPIDStart] = start;
  }
  const ns = processNamespace();
  if (ns !== undefined) {
    holder[LabelPIDNamespace] = ns;
  }
  docker.plant("container", lockName("v-busy"), holder);
  const logs: string[] = [];

  const started = Date.now();
  await cleanOtherVersions(never, {
    docker: d,
    version: "v-now",
    image: "node@sha256:img",
    logf: (s) => logs.push(s),
    // The wait is 5 s by default; the table shortens it.
    limits: limitsOf({ cleanupLockWaitMs: 100, daemonLockPollMs: 20 }),
  });

  assert.ok(Date.now() - started < 10_000, "the cleanup waited for the lock");
  assert.deepEqual(docker.left().volumes, [toolsetVolumeName("v-busy")]);
  assert.deepEqual(
    [...logs].sort(),
    [
      "removed the toolset volume " +
        toolsetVolumeName("v-old") +
        " of another version",
      "not cleaning up the toolset volume " +
        toolsetVolumeName("v-busy") +
        " of another version now: its toolset lock is busy",
    ].sort(),
  );
  // The lock of the other Run is still there, and the ones this Run took are gone.
  assert.deepEqual(docker.left().containers, [lockName("v-busy")]);
});

// A bug in the code that runs under the lock must not leave the lock behind.
test("the toolset lock is given up when the code under it fails with an error of its own", async (t) => {
  const docker = standInDocker(t, {
    containers: [{ match: { name: "toolset-probe" }, exit: 0 }],
  });
  const d = new Driver(docker.exe, undefined).withScope({
    runID: "20250101T000001Z-me",
    host: hostname(),
    pid: process.pid,
    deadline: new Date(Date.now() + 3_600_000),
  });

  await assert.rejects(
    ensure(never, {
      docker: d,
      version: "v-now",
      image: "node@sha256:img",
      logf: (line) => {
        if (line.startsWith("reusing toolset volume")) {
          throw new TypeError("a bug in the tool");
        }
      },
    }),
    TypeError,
  );

  assert.deepEqual(docker.left().containers, []);
  assert.ok(docker.lines().includes("rm --force " + lockName("v-now")));
});

// An empty image would fail only later, in `docker create`, with the daemon's
// words: a Config without an image is a bug of the tool, and it says so first.
test("a Config without an image is an internal error before any call to Docker", async (t) => {
  const docker = standInDocker(t);
  const d = new Driver(docker.exe, undefined).withScope({
    runID: "20250101T000001Z-me",
    host: hostname(),
    pid: process.pid,
    deadline: new Date(Date.now() + 3_600_000),
  });

  await assert.rejects(
    ensure(never, { docker: d, version: "v-now" }),
    /internal error: the toolset Config has no image/,
  );

  assert.deepEqual(docker.lines(), []);
});
