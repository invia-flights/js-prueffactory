import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test, type TestContext } from "node:test";

import { check as reportcheck } from "../../dev/reportcheck/main.ts";
import { tempDir } from "./cli.testutil.ts";
import { copyProject, runIDFromProgress } from "./realrun.testutil.ts";
import { markerName } from "./reportfolder.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { standInDocker } from "../testkit/docker.testutil.ts";

// Seam A with the stand-in docker: the report folder is created and claimed
// when the Run starts, before the first call to docker.

const someChecks = ["--only", "syntax.parse,security.secrets"];
const isRoot = process.getuid?.() === 0;

function assertNoDockerCall(r: StandInRun): void {
  assert.deepEqual(
    r.docker.lines(),
    [],
    "the Run called docker before it knew that it can write its Report",
  );
}

// deadPid is the process ID of a process that has ended.
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(child.pid > 0);
  return child.pid;
}

// markerText is what a Run that started at `started` leaves in its marker.
function markerText(host: string, pid: number): string {
  return [
    "run_id: 20261101T100000Z-demo-ab12",
    `host: ${host}`,
    `pid: ${String(pid)}`,
    "started_at: 2026-11-01T10:00:00Z",
    "",
  ].join("\n");
}

describe("a report folder that cannot be created fails in the first second", () => {
  test(
    "--output-dir below a parent that cannot be written",
    { skip: isRoot },
    async (t) => {
      const parent = tempDir(t);
      chmodSync(parent, 0o555);
      let r: StandInRun;
      try {
        r = await standInRun(t, [
          "test",
          copyProject(t, "typed-js-handlers"),
          ...someChecks,
          "--output-dir",
          join(parent, "reports", "attempt-3"),
        ]);
      } finally {
        chmodSync(parent, 0o755);
      }

      assert.equal(r.code, 3, r.stderr);
      assert.match(
        r.stderr,
        /^(?:.*\n)*js-prueffactory: cannot create the report folder "[^"\n]*attempt-3": mkdir [^\n]*reports: permission denied\n$/,
      );
      assert.equal(r.stdout, "");
      assertNoDockerCall(r);
    },
  );

  test("--output-dir that is a dangling symbolic link", async (t) => {
    const parent = tempDir(t);
    const link = join(parent, "reports");
    symlinkSync(join(parent, "nowhere"), link);

    const r = await standInRun(t, [
      "test",
      copyProject(t, "typed-js-handlers"),
      ...someChecks,
      "--output-dir",
      link,
    ]);

    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /cannot create the report folder "[^"\n]*reports"/);
    assert.equal(r.stdout, "");
    assertNoDockerCall(r);
  });

  test("the default folder when XDG_STATE_HOME points at a file", async (t) => {
    const file = join(tempDir(t), "state");
    writeFileSync(file, "x");

    const r = await standInRun(
      t,
      ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
      {},
      { env: { XDG_STATE_HOME: file } },
    );

    assert.equal(r.code, 3, r.stderr);
    assert.match(
      r.stderr,
      /cannot create the report folder "[^"\n]*state\/js-prueffactory\/runs\/[^"\n]*": mkdir [^\n]*: not a directory\n/,
    );
    assert.equal(r.stdout, "");
    assertNoDockerCall(r);
  });
});

describe("the marker of a Run", () => {
  test("two Runs started at the same time with one new folder: one completes, the other stops without a Docker resource", async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const out = join(tempDir(t), "shared");
    const args = ["test", original, ...someChecks, "--output-dir", out];

    const [a, b] = await Promise.all([
      standInRun(t, args),
      standInRun(t, args),
    ]);

    const [won, lost] = a.code === 3 ? [b, a] : [a, b];
    assert.equal(won.code, 0, won.stderr);
    assert.equal(won.stdout, out + "\n");
    assert.deepEqual(reportcheck(out), []);
    assert.equal(lost.code, 3, lost.stderr);
    assert.equal(lost.stdout, "");
    assert.match(
      lost.stderr,
      /another Run is writing into this folder, or one died there/,
    );
    const wonID = runIDFromProgress(won.stderr);
    assert.ok(lost.stderr.includes(`run_id: ${wonID}`), lost.stderr);
    assert.ok(lost.stderr.includes(hostname()), lost.stderr);
    assert.ok(lost.stderr.includes(`pid: ${String(process.pid)}`), lost.stderr);
    assertNoDockerCall(lost);
    assert.equal(
      won.report.run.id,
      wonID,
      "the folder holds the Report of the Run that completed",
    );
  });

  test("a folder that holds only the marker of a Run that died says that it can be deleted", async (t) => {
    const out = join(tempDir(t), "reports");
    mkdirSync(out);
    const marker = markerText(hostname(), deadPid());
    writeFileSync(join(out, markerName), marker);

    const r = await standInRun(t, [
      "test",
      copyProject(t, "typed-js-handlers"),
      ...someChecks,
      "--output-dir",
      out,
    ]);

    assert.equal(r.code, 3, r.stderr);
    assert.match(
      r.stderr,
      /belongs to a Run that did not finish and can be deleted/,
    );
    assert.ok(
      r.stderr.includes("run_id: 20261101T100000Z-demo-ab12"),
      r.stderr,
    );
    assert.doesNotMatch(r.stderr, /another Run is writing/);
    assertNoDockerCall(r);
    assert.equal(readFileSync(join(out, markerName), "utf8"), marker);
  });

  test("a folder that holds the marker of a Run that is still alive names that Run", async (t) => {
    const out = join(tempDir(t), "reports");
    mkdirSync(out);
    writeFileSync(join(out, markerName), markerText(hostname(), process.pid));

    const r = await standInRun(t, [
      "test",
      copyProject(t, "typed-js-handlers"),
      ...someChecks,
      "--output-dir",
      out,
    ]);

    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /another Run is writing into this folder/);
    assertNoDockerCall(r);
  });

  test("a folder with other content next to a marker keeps the refusal of an existing report", async (t) => {
    const out = join(tempDir(t), "reports");
    mkdirSync(out);
    writeFileSync(join(out, markerName), markerText(hostname(), deadPid()));
    writeFileSync(join(out, "report.json"), "{}");

    const r = await standInRun(t, [
      "test",
      copyProject(t, "typed-js-handlers"),
      ...someChecks,
      "--output-dir",
      out,
    ]);

    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /exists and is not empty/);
    assert.doesNotMatch(r.stderr, /can be deleted/);
    assertNoDockerCall(r);
  });

  test("the folder of a completed Run holds the Report and no marker", async (t) => {
    const out = join(tempDir(t), "reports");

    const r = await standInRun(t, [
      "test",
      copyProject(t, "typed-js-handlers"),
      ...someChecks,
      "--output-dir",
      out,
    ]);

    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, out + "\n");
    assert.ok(existsSync(join(out, "report.json")));
    assert.ok(!existsSync(join(out, markerName)));
    assert.deepEqual(reportcheck(out), []);
  });

  test("the default folder of a completed Run holds no marker", async (t) => {
    const r = await standInRun(t, [
      "test",
      copyProject(t, "typed-js-handlers"),
      ...someChecks,
    ]);

    assert.equal(r.code, 0, r.stderr);
    assert.ok(!existsSync(join(r.reportDir, markerName)));
  });

  test("the marker of a Run is in the folder while the Run works, and has the run ID, host, process ID and start time", async (t) => {
    const out = join(tempDir(t), "reports");
    let seen = "";
    const docker = standInDocker(t, {});
    const r = await standInRun(
      t,
      [
        "test",
        copyProject(t, "typed-js-handlers"),
        ...someChecks,
        "--output-dir",
        out,
      ],
      {},
      {
        docker,
        onStderrLine: (line) => {
          if (seen === "" && line.includes("started on")) {
            seen = readFileSync(join(out, markerName), "utf8");
          }
        },
      },
    );

    assert.equal(r.code, 0, r.stderr);
    assert.ok(seen.includes(`run_id: ${runIDFromProgress(r.stderr)}`), seen);
    assert.ok(seen.includes(`host: ${hostname()}`), seen);
    assert.ok(seen.includes(`pid: ${String(process.pid)}`), seen);
    assert.match(seen, /started_at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n/);
  });
});

describe("a Run that ends without a Report leaves no marker", () => {
  const failedPreflight = {
    calls: [
      {
        match: "version *",
        exit: 1,
        stderr: "Cannot connect to the Docker daemon\n",
      },
    ],
  } as const;

  async function endsWithoutReport(
    t: TestContext,
    out: string,
  ): Promise<StandInRun> {
    const r = await standInRun(
      t,
      [
        "test",
        copyProject(t, "typed-js-handlers"),
        ...someChecks,
        "--output-dir",
        out,
      ],
      failedPreflight,
    );
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.stdout, "");
    return r;
  }

  test("the folder the Run created is gone", async (t) => {
    const base = tempDir(t);
    const out = join(base, "reports", "attempt-1");

    await endsWithoutReport(t, out);

    assert.ok(!existsSync(out), "the folder of the Run is left");
    assert.deepEqual(readdirSync(base), [], "a parent the Run made is left");
  });

  test("the folder that existed before is still there, empty", async (t) => {
    const out = join(tempDir(t), "reports");
    mkdirSync(out);

    await endsWithoutReport(t, out);

    assert.deepEqual(readdirSync(out), []);
  });

  test("the default folder is gone after a failed preflight", async (t) => {
    const state = tempDir(t);
    const r = await standInRun(
      t,
      ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
      failedPreflight,
      { env: { XDG_STATE_HOME: state } },
    );

    assert.equal(r.code, 3, r.stderr);
    assert.deepEqual(readdirSync(state), []);
  });
});

test("reportcheck ignores the marker", async (t) => {
  const r = await standInRun(t, [
    "test",
    copyProject(t, "typed-js-handlers"),
    ...someChecks,
  ]);
  assert.equal(r.code, 0, r.stderr);

  writeFileSync(join(r.reportDir, markerName), markerText(hostname(), 1));

  assert.deepEqual(reportcheck(r.reportDir), []);
  assert.ok(markerName.startsWith("."));
});
