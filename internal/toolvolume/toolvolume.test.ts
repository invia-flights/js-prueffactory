import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { Driver } from "../docker/driver.ts";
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
import { standInDocker } from "../testkit/docker.testutil.ts";
import {
  cleanOtherVersions,
  ensure,
  lockName,
  toolsetVolumeName,
} from "./toolvolume.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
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

// The fake docker CLI of the Go recording (testdata/go-oracle.go.txt), word
// for word: it records every call and answers just enough.
const oracleScript = `#!/bin/sh
for a in "$@"; do printf '%s\\037' "$a"; done >> "$(dirname "$0")/calls"
printf '\\036' >> "$(dirname "$0")/calls"
case "$1 $2" in
  "volume inspect") case "$*" in *unlabelled*) echo "" ;; *) echo toolset ;; esac; exit 0 ;;
  "volume ls") for v in $VOLUMES; do echo "$v"; done; exit 0 ;;
  "volume rm") case "$3" in *busy*) echo 'Error response from daemon: remove x: volume is in use' >&2; exit 1 ;; esac; exit 0 ;;
esac
case "$1" in
  inspect)
    case "$*" in *toolset-probe*) if [ "$MODE" != reuse ]; then echo '{"ExitCode":1,"OOMKilled":false}'; exit 0; fi ;; esac
    case "$*" in *toolset-install*) if [ "$MODE" = fail ]; then echo '{"ExitCode":1,"OOMKilled":false}'; exit 0; fi ;; esac
    echo '{"ExitCode":0,"OOMKilled":false}' ;;
  start) case "$*" in *toolset-install*) if [ "$MODE" = fail ]; then echo 'line one' >&2; echo 'line two' >&2; echo 'npm error code E401' >&2; echo 'npm error 401 Unauthorized' >&2; fi ;; esac ;;
esac
exit 0
`;

interface Fake {
  d: Driver;
  dir: string;
  calls(): string[][];
}

function fake(t: TestContext, mode: string, volumes: string): Fake {
  const dir = tempDir(t);
  writeFileSync(join(dir, "docker"), oracleScript, { mode: 0o755 });
  const d = new Driver(join(dir, "docker"), [
    "PATH=/usr/bin:/bin",
    "MODE=" + mode,
    "VOLUMES=" + volumes,
  ]).withScope({ runID: "RUN", host: "h", pid: 1, deadline: new Date(0) });
  return {
    d,
    dir,
    calls() {
      let data: string;
      try {
        data = readFileSync(join(dir, "calls"), "utf8");
      } catch {
        return [];
      }
      return data
        .split("\x1e")
        .filter((c) => c !== "")
        .map((c) => c.split("\x1f").slice(0, -1));
    },
  };
}

const others =
  "jspf-toolset-VNOW jspf-toolset-vold jspf-toolset-vbusy someone-elses-volume";

const replays: Record<
  string,
  [
    mode: string,
    volumes: string,
    f: (f: Fake, logf: (s: string) => void) => Promise<void>,
  ]
> = {
  "ensure installs": ["install", others, ensureCase("VNOW")],
  "ensure reuses": ["reuse", others, ensureCase("VNOW")],
  "ensure install fails": ["fail", "", ensureCase("VNOW")],
  "ensure gives up on a volume that never gets its labels": [
    "reuse",
    "",
    ensureCase("unlabelled"),
  ],
  "clean other versions": [
    "reuse",
    others,
    async (f, logf) => {
      await cleanOtherVersions(never, {
        docker: f.d,
        version: "VNOW",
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

// Ensure and CleanOtherVersions call the docker CLI with the Go build's
// arguments in the Go build's order, and log and fail with its words, so a
// Run of either build fills, finds, holds and removes the same volumes.
for (const want of oracle.cases) {
  test(`Go parity: ${want.name}`, async (t) => {
    const replay = replays[want.name];
    assert.ok(replay, `no replay for ${want.name}`);
    const [mode, volumes, run] = replay;
    const f = fake(t, mode, volumes);
    const logs: string[] = [];
    const logf = (s: string): void => {
      logs.push(s.replaceAll(f.dir, "<cache>"));
    };
    let error = "";
    try {
      await run(f, logf);
    } catch (err) {
      error = (err as Error).message.replaceAll(f.dir, "<cache>");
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
      calls.filter((c) => !lockCall(c)).map(withoutSwapAndLogLimits),
      want.calls ?? [],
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

// fakeDocker answers `volume ls` with the given toolset volumes and records
// every `volume rm` in the returned log. `volume rm` of a name that contains
// "busy" fails the way Docker fails for a volume a container uses.
function fakeDocker(
  t: TestContext,
  ...volumes: string[]
): { d: Driver; removals: () => string[] } {
  const dir = tempDir(t);
  const log = join(dir, "calls");
  writeFileSync(
    join(dir, "docker"),
    `#!/bin/sh
case "$1 $2" in
  "volume ls") printf '%s\\n' ${volumes.map((v) => `'${v}'`).join(" ")} ;;
  "volume rm") echo "$*" >> ${log}
    case "$3" in *busy*) echo 'Error response from daemon: remove x: volume is in use' >&2; exit 1 ;; esac ;;
esac
`,
    { mode: 0o755 },
  );
  const d = new Driver(join(dir, "docker"), undefined).withScope({
    runID: "r",
    host: "h",
    pid: 1,
    deadline: new Date(Date.now() + 3_600_000),
  });
  return {
    d,
    removals() {
      try {
        return readFileSync(log, "utf8").trim().split("\n");
      } catch {
        return [];
      }
    },
  };
}

// Spec: the Run removes the toolset volumes of other toolset versions at its
// start, not only when a Check that uses the toolset is about to run.
test("other toolset versions are removed at start but never the current one", async (t) => {
  const { d, removals } = fakeDocker(
    t,
    toolsetVolumeName("v-now"),
    toolsetVolumeName("v-old"),
    toolsetVolumeName("v-busy"),
    "someone-elses-volume",
  );

  await cleanOtherVersions(never, {
    docker: d,
    version: "v-now",
  });

  const got = removals().join("\n");
  assert.ok(got.includes("volume rm " + toolsetVolumeName("v-old")), got);
  assert.ok(!got.includes(toolsetVolumeName("v-now")), got);
  assert.ok(!got.includes("someone-elses-volume"), got);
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
