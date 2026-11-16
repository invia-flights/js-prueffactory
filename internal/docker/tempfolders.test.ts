import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";
import {
  ownerFileName,
  sweepTempFolders,
  writeOwnerFile,
} from "./tempfolders.ts";
import type { ProcessView } from "./procid.ts";

// The sweep of temporary folders at the level of its input: the one check
// that a test cannot reach through a Run, because it cannot change the owner
// of a folder. The sweep is handed the user it removes folders for.

const runID = "20250101T000000Z-demo";
const nobodyRuns: ProcessView = {
  namespace: undefined,
  look: () => ({ running: false }),
};
const now = new Date("2026-01-01T00:00:00Z");
const scope = {
  runID,
  host: "this-host",
  pid: 4242,
  deadline: new Date("2025-01-01T00:00:00Z"),
};

function plant(tmp: string): string {
  const dir = join(tmp, `jspf-${runID}-abcdef`);
  mkdirSync(join(dir, "snapshot"), { recursive: true });
  writeFileSync(join(dir, "snapshot", ".env"), "API_KEY=sk_prod_0000\n");
  writeOwnerFile(dir, scope);
  return dir;
}

describe("sweepTempFolders", () => {
  const me = process.getuid?.() ?? -1;

  test("removes the folder of a dead Run that the given user owns", async (t) => {
    const tmp = tempDir(t);
    const dir = plant(tmp);

    const res = await sweepTempFolders(
      tmp,
      new AbortController().signal,
      now,
      "this-host",
      "other-run",
      nobodyRuns,
      me,
    );

    assert.deepEqual(res.removed, [dir]);
    assert.equal(res.error, undefined);
    assert.equal(existsSync(dir), false);
  });

  test("leaves a folder that another user owns", async (t) => {
    const tmp = tempDir(t);
    const dir = plant(tmp);

    const res = await sweepTempFolders(
      tmp,
      new AbortController().signal,
      now,
      "this-host",
      "other-run",
      nobodyRuns,
      me + 1,
    );

    assert.deepEqual(res.removed, []);
    assert.equal(res.error, undefined);
    assert.ok(existsSync(join(dir, "snapshot", ".env")));
  });

  test("leaves everything where the current user is not known", async (t) => {
    const tmp = tempDir(t);
    const dir = plant(tmp);

    const res = await sweepTempFolders(
      tmp,
      new AbortController().signal,
      now,
      "this-host",
      "other-run",
      nobodyRuns,
      null,
    );

    assert.deepEqual(res.removed, []);
    assert.ok(existsSync(dir));
  });

  test("never touches the folder of the Run that sweeps", async (t) => {
    const tmp = tempDir(t);
    const dir = plant(tmp);

    const res = await sweepTempFolders(
      tmp,
      new AbortController().signal,
      now,
      "this-host",
      runID,
      nobodyRuns,
      me,
    );

    assert.deepEqual(res.removed, []);
    assert.ok(existsSync(dir));
  });

  test("stops at an interrupt", async (t) => {
    const tmp = tempDir(t);
    const dir = plant(tmp);

    const res = await sweepTempFolders(
      tmp,
      AbortSignal.abort(),
      now,
      "this-host",
      "other-run",
      nobodyRuns,
      me,
    );

    assert.deepEqual(res.removed, []);
    assert.ok(existsSync(dir));
  });

  test("names a temporary folder it cannot list", async (t) => {
    const tmp = tempDir(t);

    const res = await sweepTempFolders(
      join(tmp, "missing"),
      new AbortController().signal,
      now,
      "this-host",
      "other-run",
      nobodyRuns,
      me,
    );

    assert.deepEqual(res.removed, []);
    assert.match(res.error?.message ?? "", /missing/);
  });
});

describe("writeOwnerFile", () => {
  test("writes the fields of the Docker labels and refuses to overwrite", (t) => {
    const dir = tempDir(t);

    writeOwnerFile(dir, { ...scope, pidStart: "99", pidNamespace: "pid:[1]" });

    const fields = JSON.parse(
      readFileSync(join(dir, ownerFileName), "utf8"),
    ) as Record<string, string>;
    assert.deepEqual(fields, {
      "js-prueffactory.run-id": runID,
      "js-prueffactory.host": "this-host",
      "js-prueffactory.pid": "4242",
      "js-prueffactory.deadline": "2025-01-01T00:00:00Z",
      "js-prueffactory.pid-start": "99",
      "js-prueffactory.pid-namespace": "pid:[1]",
    });
    assert.throws(() => {
      writeOwnerFile(dir, scope);
    }, /EEXIST/);
  });
});
