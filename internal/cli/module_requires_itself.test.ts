// Seam A with the stand-in docker (spec gates-only-for-real-defects, ticket
// 15, finding Q2): a module that requires itself is one `circular-import`
// Finding, and it does not end modules.cycles. The Go build threw for a cycle
// of one member: the Check ended tool_error with internal_error, every other
// Finding of the package was lost and the Run exited 2.
//
// The stand-in answers the cruise container with what the pinned
// dependency-cruiser printed through js/depcruise.js on the test project
// module-requires-itself (the fixture has the version in its name).
// src/service.js requires itself,
// src/ring/a.js and src/ring/b.js require each other, src/esm.mjs imports
// itself in ES module form and src/lib/index.js requires its own folder.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { selfImportCruiseOutput } from "../checks/self_import.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import type { Full } from "./suites.testutil.ts";

async function runCycles(t: TestContext): Promise<{ r: StandInRun; s: Full }> {
  const dir = copyProject(t, "module-requires-itself");
  const r = await standInRun(
    t,
    ["test", dir, "--only", "package.install,modules.cycles"],
    {
      containers: [
        {
          match: { cmd: "/jspf/depcruise.js" },
          stdout: selfImportCruiseOutput(),
        },
      ],
    },
  );
  assert.notEqual(r.reportDir, "", r.stderr);
  const s = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
  return { r, s };
}

void test("a module that requires itself is a Finding and the cycle of two modules is kept", async (t) => {
  const { r, s } = await runCycles(t);

  const e = s.checks.find((c) => c.check_id === "modules.cycles");
  assert.ok(e, "modules.cycles is in the Report");
  assert.equal(
    e.status,
    "completed",
    `${e.reason_code ?? ""}: ${e.reason ?? ""}`,
  );
  assert.equal(
    r.code,
    0,
    `the exit code does not come from this Check\n${r.stderr}`,
  );

  const cycles = s.findings
    .filter((f) => f.check_id === "modules.cycles")
    .filter((f) => f.rule_id === "circular-import");
  const byFile = new Map(cycles.map((f) => [f.locations[0]?.path, f]));
  assert.deepEqual(
    [...byFile.keys()].sort(),
    ["src/esm.mjs", "src/lib/index.js", "src/ring/a.js", "src/service.js"],
    "one Finding for each module that imports itself and one for the ring",
  );
  for (const file of ["src/service.js", "src/esm.mjs", "src/lib/index.js"]) {
    const f = byFile.get(file);
    assert.ok(f, file);
    assert.equal(f.locations.length, 1, `${file}: one location`);
    assert.equal(f.message, "The module imports itself.");
    assert.equal(f.severity, "warning");
    assert.equal(f.gate, false);
    assert.equal(f.title, "A module imports itself");
  }
  const ring = byFile.get("src/ring/a.js");
  assert.ok(ring);
  assert.deepEqual(
    ring.locations.map((l) => l.path),
    ["src/ring/a.js", "src/ring/b.js"],
  );
  assert.equal(ring.severity, "warning");
  assert.equal(s.summary.gates, 0);
});
