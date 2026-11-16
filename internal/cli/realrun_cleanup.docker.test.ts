// The safety net of realRun removes whatever a Run left on the daemon, so a
// failing test never leaves containers or volumes. It finds them by the run
// ID of the Report; the name of the report folder is not the run ID when the
// Run has an --output-dir.
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { test } from "node:test";

import { docker } from "../docker/realdocker.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import {
  assertNoRunResources,
  copyProject,
  realRun,
} from "./realrun.testutil.ts";
import { defaultNodeImageRef } from "../toolset/node.ts";

test("the cleanup of realRun removes the containers and volumes of a Run with an --output-dir", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const out = join(tempDir(t), "report-in-a-folder-of-its-own");
  let runID = "";

  // The cleanup of a test runs when the test ends, so the Run is made in a
  // subtest and the leftovers are checked after it.
  await t.test("a Run that leaves a container and a volume", async (st) => {
    const r = await realRun(st, ["test", original, "--output-dir", out]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), out);
    runID = r.report.run.id;
    assert.notEqual(runID, "");
    assert.notEqual(basename(out), runID, "the folder name is not the run ID");
    assert.equal(r.runID, runID, "realRun takes the run ID from the Report");

    // What a Run that was killed would leave behind.
    const label = `js-prueffactory.run-id=${runID}`;
    for (const args of [
      ["volume", "create", "--label", label, `jspf-${runID}-leftover`],
      [
        "create",
        "--label",
        label,
        "--name",
        `jspf-${runID}-leftover`,
        defaultNodeImageRef(),
        "true",
      ],
    ]) {
      const c = docker(...args);
      assert.equal(c.status, 0, c.stderr);
    }
  });

  assertNoRunResources(runID);
});
