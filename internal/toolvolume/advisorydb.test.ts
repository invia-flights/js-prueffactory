// Go: advisorydb_test.go, and the Go recording of EnsureAdvisoryDB
// (testdata/go-oracle-advisorydb.go.txt), replayed against the stand-in docker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Driver } from "../docker/driver.ts";
import { withoutSwapAndLogLimits } from "../docker/limits.testutil.ts";
import { quote } from "../gocompat/fmt.ts";
import { formatRFC3339 } from "../gocompat/time.ts";
import {
  advisoryLockName,
  ensureAdvisoryDB,
  formatDBDate,
  needsRefresh,
  parseDBDate,
} from "./advisorydb.ts";
import {
  type ContainerAnswer,
  standInDocker,
} from "../testkit/docker.testutil.ts";

interface OracleCase {
  name: string;
  mode: string;
  date: string;
  now: string;
  error: string;
  result: string;
  logs: string[];
  calls: string[][] | null;
}

interface DateCase {
  in: string;
  ok: boolean;
  utc: string;
  needsRefresh: boolean;
}

const oracle = JSON.parse(
  readFileSync(
    new URL("testdata/go-oracle-advisorydb.json", import.meta.url),
    "utf8",
  ),
) as { cases: OracleCase[]; dates: DateCase[] };

const never = new AbortController().signal;

// The Go recording ran ensureAdvisoryDB against a fake docker CLI whose
// containers ended by the case's mode: the probe prints the date of the
// database (or finds none), and one step of the refresh fails. The replay
// states the same endings to the stand-in docker of the test kit.
function containersOf(mode: string, date: string): ContainerAnswer[] {
  const probe: ContainerAnswer =
    date === ""
      ? { match: { name: "advisorydb-probe" }, exit: 1 }
      : { match: { name: "advisorydb-probe" }, exit: 0, stdout: date };
  const failing: Record<string, ContainerAnswer> = {
    clear: {
      match: { name: "advisorydb-clear" },
      exit: 1,
      stderr: "rm: cannot remove\n",
    },
    download: {
      match: { name: "advisorydb-download" },
      exit: 2,
      stderr: "one\ntwo\nthree\nfour: no route to host\n",
    },
    vulns: { match: { name: "advisorydb-download" }, exit: 1 },
    swap: {
      match: { name: "advisorydb-swap" },
      exit: 1,
      stderr: "mv: cannot stat\n",
    },
  };
  const fails = failing[mode];
  return fails === undefined ? [probe] : [fails, probe];
}

// The volume, the download date, the refresh flag and the warning appear in
// the Report and in every later Run's decision. ensureAdvisoryDB calls the
// docker CLI with the Go build's arguments in the Go build's order and logs
// and fails with its words, so a database either build downloaded is the
// other's too.
for (const want of oracle.cases) {
  test(`Go parity: ${want.name}`, async (t) => {
    const docker = standInDocker(t, {
      containers: containersOf(want.mode, want.date),
    });
    const d = new Driver(docker.exe, undefined).withScope({
      runID: "RUN",
      host: "h",
      pid: 1,
      deadline: new Date(0),
    });
    const logs: string[] = [];
    let error = "";
    let result = "";
    try {
      const db = await ensureAdvisoryDB(never, {
        docker: d,
        scanner: "osv@sha256:scanner",
        helper: "alpine@sha256:helper",
        now: () => new Date(want.now),
        logf: (s) => logs.push(s),
      });
      result = `${db.name} ${formatRFC3339(db.date, { fraction: true })} refreshed=${String(db.refreshed)} warning=${quote(db.warning)}`;
    } catch (err) {
      error = (err as Error).message;
    }
    assert.equal(error, want.error);
    assert.equal(result, want.result);
    // The lock is a container of the daemon now (spec 16, ticket 18; finding
    // D4): the first progress line names the lock and no longer a folder, and
    // its calls are new. The test states both itself and keeps comparing every
    // other line and every other call.
    const waiting = (l: string): boolean =>
      l.startsWith("waiting for the advisory database lock");
    assert.deepEqual(
      logs.filter((l) => !waiting(l)),
      want.logs.filter((l) => !waiting(l)),
    );
    assert.deepEqual(logs.filter(waiting), [
      "waiting for the advisory database lock jspf-lock-advisorydb",
    ]);
    const calls = docker.calls();
    const lockCall = (c: string[]): boolean =>
      (c[0] === "create" && c[2] === advisoryLockName) ||
      (c[0] === "rm" && (c.at(-1) ?? "") === advisoryLockName);
    assert.deepEqual(
      calls.filter((c) => !lockCall(c)).map(withoutSwapAndLogLimits),
      want.calls ?? [],
    );
    // The lock was taken once and given up again, whatever the download did.
    const taken = calls.filter((c) => c[0] === "create" && lockCall(c));
    const given = calls.filter((c) => c[0] === "rm" && lockCall(c));
    assert.equal(taken.length, 1);
    assert.equal(given.length, 1);
    // The lock is taken before the volume is looked at and given up after the last step.
    assert.equal(calls.indexOf(taken[0] ?? []), 0);
    assert.equal(calls.lastIndexOf(given[0] ?? []), calls.length - 1);
  });
}

test("Go parity: the date file is read as Go's time.Parse(time.RFC3339) reads it", () => {
  const now = new Date("2026-10-26T12:00:00Z");
  for (const c of oracle.dates) {
    const got = parseDBDate(c.in);
    assert.equal(got !== null, c.ok, JSON.stringify(c.in));
    if (got !== null) {
      // A Date holds milliseconds; Go keeps nanoseconds.
      assert.equal(
        formatRFC3339(got, { fraction: true }),
        c.utc.replace(/(\.\d{3})\d+Z$/, "$1Z"),
        c.in,
      );
    }
    assert.equal(needsRefresh(got, now), c.needsRefresh, JSON.stringify(c.in));
  }
});

test("the advisory database is refreshed when older than twenty-four hours", () => {
  // Go: TestTheAdvisoryDatabaseIsRefreshedWhenOlderThanTwentyFourHours
  const now = new Date("2026-10-26T12:00:00Z");
  for (const [name, date, want] of [
    ["an hour old", "2026-10-26T11:00:00Z", false],
    ["exactly 24 hours old", "2026-10-25T12:00:00Z", false],
    ["a second over 24 hours", "2026-10-25T11:59:59Z", true],
    ["a week old", "2026-10-19T12:00:00Z", true],
    ["no date at all", "", true],
    ["a date nobody can read", "yesterday", true],
    ["a date in the future", "2026-10-27T12:00:00Z", true],
  ] as const) {
    assert.equal(needsRefresh(parseDBDate(date), now), want, name);
  }
});

test("the database date round-trips through its marker file", () => {
  // Go: TestTheDatabaseDateRoundTripsThroughItsMarkerFile
  const d = new Date("2026-10-26T08:30:15Z");
  assert.equal(parseDBDate(formatDBDate(d) + "\n")?.getTime(), d.getTime());
});

test("a long hostile date file is read in linear time", () => {
  const start = performance.now();
  for (const s of [
    "2026-10-26T11:00:00." + "1".repeat(1 << 20),
    "2026-10-26T11:00:00." + "1".repeat(1 << 20) + "x",
    " ".repeat(1 << 20) + "x",
  ]) {
    parseDBDate(s);
  }
  assert.ok(performance.now() - start < 2000);
});
