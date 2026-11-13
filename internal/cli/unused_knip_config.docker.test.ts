// Seam A with a real Docker daemon and the toolset volume: Knip does not apply
// the project's ignore file, uses the project's own knip.json and says so
// (spec 19, ticket 14; finding Q10). The fast version of the Knip parts, with
// recorded answers, is unused_knip_config.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import { findingsOf, full, oneExecution } from "./suites.testutil.ts";

test("an unused file that the ignore file names is reported, the folder that knip.json ignores is not, and the Report names knip.json", async (t) => {
  const original = copyProject(t, "knip-gitignore");

  const r = await realRun(t, [
    "test",
    original,
    "--only",
    "package.install,quality.unused",
  ]);

  assertNothingLeft(r);
  const s = full(r);
  const e = oneExecution(s, "quality.unused");
  assert.equal(e.status, "completed", e.reason ?? "");
  assert.deepEqual(
    findingsOf(s, "quality.unused").map((f) => [
      f.rule_id,
      f.locations[0]?.path,
    ]),
    [["unused-file", "src/scratch.js"]],
  );
  assert.deepEqual(
    s.limitations
      .filter((l) => l.reason_code === "project_knip_config_used")
      .map((l) => [l.check_id, l.message]),
    [
      [
        "quality.unused",
        "Knip used the project's own configuration `knip.json`. Files, exports and dependencies that it ignores are not reported.",
      ],
    ],
  );
});
