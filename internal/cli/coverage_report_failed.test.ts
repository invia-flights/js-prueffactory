// Seam A with the stand-in docker (spec 25, ticket 17, finding T16): the c8
// report step of tests.coverage fails, and the Report says why. The reason
// keeps the exit code of c8 and the end of its output, as one redacted line,
// and the raw output is kept as artifacts of the Check.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { eventFileOf, wholeRun } from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const installedMocha = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

interface CoverageReport {
  checks: {
    check_id: string;
    status: string;
    reason_code: string | null;
    reason: string | null;
  }[];
  artifacts: { check_id: string; path: string }[];
}

test("a c8 report that exits with an error gives tests.coverage a reason with the exit code and the end of its output, and keeps the raw output", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    [
      "test",
      original,
      "--only",
      "package.install,tests.existing,tests.coverage",
    ],
    {
      containers: [
        installedMocha,
        eventFileOf(wholeRun(2)),
        {
          match: { name: "coveragereport-c-0002" },
          exit: 3,
          stderr:
            "c8: no coverage data found\nc8: stand-in report failed in /work\n",
        },
      ],
    },
  );

  assert.notEqual(r.reportDir, "", r.stderr);
  const report = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as CoverageReport;
  const e = report.checks.find((c) => c.check_id === "tests.coverage");
  assert.equal(e?.status, "tool_error", r.stderr);
  assert.equal(e.reason_code, "no_coverage_output");
  const reason = e.reason ?? "";
  assert.match(reason, /exited with code 3/);
  assert.match(reason, /c8: stand-in report failed in \/work/);
  assert.ok(!reason.includes("\n"), "the output is one line in the reason");
  // The raw output is kept, not only its end, and the reason names it.
  const raw = report.artifacts.filter(
    (a) => a.check_id === "tests.coverage" && a.path.endsWith(".stderr.txt"),
  );
  assert.equal(raw.length, 1, JSON.stringify(report.artifacts));
  assert.ok(reason.includes(raw[0]?.path ?? "?"), reason);
  assert.deepEqual(check(r.reportDir), []);
});
