import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a lockfile that exists but cannot be read.
// Spec 15 (X12): the lockfile goes through the capped reader, which reads
// regular files only. A link is not followed, also when its target is
// missing, and package.manifest says so as a gap (partial, with the reason
// code of the other lockfile Checks) and not as a failure. Before, a link to
// nothing was a failure of the Check with the reason read_failed.

test("a lockfile that is a link to nothing is not followed: package.manifest is partial with lockfile_unreadable and no Finding", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": '{"name":"x","version":"1.0.0","private":true}\n',
  });
  symlinkSync("missing-lockfile.json", join(dir, "package-lock.json"));

  const r = await standInRun(t, ["test", dir, "--only", "package.manifest"]);

  const c = r.report.checks.find((e) => e.check_id === "package.manifest");
  assert.ok(c, r.stderr);
  assert.equal(c.status, "partial", r.stderr);
  assert.equal(c.reason_code, "lockfile_unreadable");
  assert.equal(
    reasonOf(r, "package.manifest"),
    "package-lock.json is a symbolic link or not a regular file, which the Checks do not follow",
  );
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "package.manifest"),
    [],
  );
});
