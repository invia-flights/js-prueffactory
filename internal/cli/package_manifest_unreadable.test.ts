import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a file that exists but cannot be read is a
// failure of the Check with the reason read_failed, not a Finding about the
// project.

test("a lockfile that is a link to nothing gives package.manifest the reason read_failed and no Finding", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": '{"name":"x","version":"1.0.0","private":true}\n',
  });
  symlinkSync("missing-lockfile.json", join(dir, "package-lock.json"));

  const r = await standInRun(t, ["test", dir, "--only", "package.manifest"]);

  const c = r.report.checks.find((e) => e.check_id === "package.manifest");
  assert.ok(c, r.stderr);
  assert.equal(c.status, "tool_error", r.stderr);
  assert.equal(c.reason_code, "read_failed");
  assert.match(
    reasonOf(r, "package.manifest"),
    /^cannot read package-lock\.json: /,
  );
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "package.manifest"),
    [],
  );
});
