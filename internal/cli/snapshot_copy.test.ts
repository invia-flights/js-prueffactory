import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: what a user sees while the Original is
// copied into the Snapshot and while it is hashed again at the end. The
// README says: the copy counts against the Budget, an interrupt ends the Run as
// one before it started, and a project that holds more than 4 GiB without
// node_modules and .git is refused.

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
// Under load a copy of 200 MiB takes seconds; a stop within this many
// milliseconds of the interrupt is ten times what one second asks for.
const stopWithinMs = 10_000;
const testTimeout = 180_000;

const onlyManifest = ["--only", "package.manifest"];

interface FileSpec {
  /** sizeBytes is the length of the file; the content is zeros. */
  sizeBytes: number;
}

// project writes a project folder with a package.json and the given files.
// A file is a sparse zero file: it costs no time to create, and a copy reads
// and writes every byte of it as for any other file.
function project(t: TestContext, files: Record<string, FileSpec> = {}): string {
  const root = join(tempDir(t), "app");
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    '{"name":"app","version":"1.0.0"}\n',
  );
  for (const [name, spec] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    truncateSync(path, spec.sizeBytes);
  }
  return root;
}

// copyStarted says whether the Run's Snapshot copy has begun in tmp.
function copyStarted(tmp: string): boolean {
  return readdirSync(tmp).some(
    (name) =>
      name.startsWith("jspf-") && existsSync(join(tmp, name, "snapshot")),
  );
}

// assertNothingLeft is the end of a Run that wrote no Report: no copy in the
// temporary folder, no report folder, nothing in Docker.
function assertNothingLeft(
  r: StandInRun,
  tmp: string,
  reportDir: string,
): void {
  assert.deepEqual(readdirSync(tmp), [], "the Snapshot copy is left");
  assert.equal(existsSync(reportDir), false, "the report folder is left");
  assert.equal(r.stdout, "", "a Report folder was printed");
  r.docker.assertNothingLeft();
}

test(
  "an interrupt during the copy of a big file ends the Run within seconds as one before it started: exit 130, no Report, no copy and no report folder",
  { timeout: testTimeout },
  async (t) => {
    const original = project(t, { "big.bin": { sizeBytes: 200 * MiB } });
    const tmp = tempDir(t);
    const reportDir = join(tempDir(t), "report");
    const stop = new AbortController();
    let interruptedAt = 0;
    const poll = setInterval(() => {
      if (copyStarted(tmp)) {
        clearInterval(poll);
        setTimeout(() => {
          interruptedAt = Date.now();
          stop.abort();
        }, 50);
      }
    }, 2);
    t.after(() => {
      clearInterval(poll);
    });

    const r = await standInRun(
      t,
      ["test", original, ...onlyManifest, "--output-dir", reportDir],
      {},
      { signal: stop.signal, env: { TMPDIR: tmp } },
    );
    const endedAt = Date.now();

    assert.ok(interruptedAt > 0, "the test never saw the copy start");
    assert.equal(r.code, 130, r.stderr);
    assert.match(
      r.stderr,
      /interrupted before the Run started, no Report was written\n$/,
    );
    assert.doesNotMatch(r.stderr, /snapshot taken/);
    assert.ok(
      endedAt - interruptedAt < stopWithinMs,
      `the Run took ${String(endedAt - interruptedAt)} ms to end after the interrupt`,
    );
    assertNothingLeft(r, tmp, reportDir);
  },
);

test(
  "a project over the Snapshot size limit, 12 MiB against 10 MiB, is refused before a byte is copied: exit 3 and the measured size in the message; node_modules and .git do not count",
  { timeout: testTimeout },
  async (t) => {
    const original = project(t, {
      "data/a.bin": { sizeBytes: 7 * MiB },
      "data/b.bin": { sizeBytes: 5 * MiB },
      "node_modules/dep/big.bin": { sizeBytes: 50 * MiB },
      "packages/x/node_modules/dep/big.bin": { sizeBytes: 50 * MiB },
      ".git/objects/pack.bin": { sizeBytes: 50 * MiB },
    });
    const tmp = tempDir(t);
    const reportDir = join(tempDir(t), "report");

    const r = await standInRun(
      t,
      ["test", original, ...onlyManifest, "--output-dir", reportDir],
      {},
      { env: { TMPDIR: tmp }, limits: { snapshotMaxBytes: 10 * MiB } },
    );

    assert.equal(r.code, 3, r.stderr);
    assert.match(
      r.stderr,
      /js-prueffactory: the project holds 0\.012 GiB without node_modules and \.git; a Run copies it and accepts at most 0\.0098 GiB\n/,
    );
    assert.doesNotMatch(r.stderr, /snapshot taken/);
    assertNothingLeft(r, tmp, reportDir);
  },
);

test(
  "a project of 12 MiB below node_modules and .git only is copied under a limit of 10 MiB",
  { timeout: testTimeout },
  async (t) => {
    const original = project(t, {
      "node_modules/dep/big.bin": { sizeBytes: 12 * MiB },
      ".git/objects/pack.bin": { sizeBytes: 12 * MiB },
    });

    const r = await standInRun(
      t,
      ["test", original, ...onlyManifest],
      {},
      { limits: { snapshotMaxBytes: 10 * MiB } },
    );

    assert.match(r.stderr, /snapshot taken: 1 files/);
    assert.equal(r.report.run.status, "completed");
  },
);

test(
  "a project of 4.25 GiB is refused with the default limit of 4 GiB, and the message names both sizes",
  { timeout: testTimeout },
  async (t) => {
    const original = project(t, {
      "big.bin": { sizeBytes: Math.round(4.25 * GiB) },
    });
    const tmp = tempDir(t);
    const reportDir = join(tempDir(t), "report");

    const r = await standInRun(
      t,
      ["test", original, ...onlyManifest, "--output-dir", reportDir],
      {},
      { env: { TMPDIR: tmp } },
    );

    assert.equal(r.code, 3, r.stderr);
    assert.match(
      r.stderr,
      /js-prueffactory: the project holds 4\.3 GiB without node_modules and \.git; a Run copies it and accepts at most 4 GiB\n/,
    );
    assertNothingLeft(r, tmp, reportDir);
  },
);

test(
  "a Budget that ends while the project is copied gives exit 3 and the fixed message, writes no Report and leaves no folder",
  { timeout: testTimeout },
  async (t) => {
    // 3 GiB take far longer to copy than the Budget of a second lasts.
    const original = project(t, { "big.bin": { sizeBytes: 3 * GiB } });
    const tmp = tempDir(t);
    const reportDir = join(tempDir(t), "report");

    const r = await standInRun(
      t,
      [
        "test",
        original,
        ...onlyManifest,
        "--budget",
        "1s",
        "--output-dir",
        reportDir,
      ],
      {},
      {
        env: { TMPDIR: tmp },
        // The smallest Budget is the reserve plus the work time; the table
        // shortens both so that a Budget of a second is allowed.
        limits: { reserveMs: 500, minimumWorkMs: 500 },
      },
    );

    assert.equal(r.code, 3, r.stderr);
    assert.match(
      r.stderr,
      /js-prueffactory: the Budget ended while the project was copied\n$/,
    );
    assert.doesNotMatch(r.stderr, /snapshot taken/);
    assertNothingLeft(r, tmp, reportDir);
  },
);

test(
  "an interrupt during the final comparison gives a Report with original_not_verified, exit 130",
  { timeout: testTimeout },
  async (t) => {
    // The comparison reads 200 MiB again, which takes far longer than the
    // 20 ms between the last Check and the interrupt.
    const original = project(t, { "big.bin": { sizeBytes: 200 * MiB } });
    const stop = new AbortController();
    let interrupted = false;

    const r = await standInRun(
      t,
      ["test", original, ...onlyManifest],
      {},
      {
        signal: stop.signal,
        onStderrLine: (line) => {
          if (
            !interrupted &&
            line.includes(" ran as a prerequisite of redaction: ")
          ) {
            interrupted = true;
            setTimeout(() => {
              stop.abort();
            }, 20);
          }
        },
      },
    );

    assert.ok(
      interrupted,
      "the test never saw the secret scan, the last Check, end",
    );
    assert.equal(r.code, 130, r.stderr);
    assert.equal(r.report.run.status, "cancelled");
    const limitation = (
      r.report.limitations as { reason_code: string; message: string }[]
    ).find((l) => l.reason_code === "original_not_verified");
    assert.match(
      limitation?.message ?? "",
      /^the Original could not be re-hashed at the end of the Run: .*interrupted/,
    );
    assert.equal(r.report.source.original_unchanged, false);
    assert.match(r.stderr, /warning: cannot re-hash the Original: /);
  },
);
