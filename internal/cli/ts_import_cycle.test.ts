// Seam A with the stand-in docker (spec checks-find-what-they-say, ticket 11,
// finding Q5): modules.cycles gives the TypeScript files of a package to
// dependency-cruiser, and a TypeScript file that it could not parse ends the
// Check `partial` in the Report, with the Limitation naming the file.
//
// The stand-in answers the cruise container with what js/depcruise.js prints
// for the made-up project ts-import-cycle (the toolset test
// modules_cycles_typescript.toolset.test.ts runs the real helper on it).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { ruleFindings } from "./graph.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import type { Full } from "./suites.testutil.ts";

function cruiseOutput(unparsed: string[]): string {
  return JSON.stringify({
    version: "18.7.0",
    total_cruised: 5,
    violations: [
      {
        rule: "no-circular",
        from: "src/customers.ts",
        to: "src/orders.ts",
        specifier: "./orders.ts",
        cycle: ["src/orders.ts", "src/customers.ts"],
      },
    ],
    unresolved: [],
    edges: {},
    unparsed,
    unparsed_total: unparsed.length,
  });
}

async function runCycles(
  t: TestContext,
  unparsed: string[],
): Promise<{ r: StandInRun; s: Full }> {
  const dir = copyProject(t, "ts-import-cycle");
  const r = await standInRun(
    t,
    ["test", dir, "--only", "package.install,modules.cycles"],
    {
      containers: [
        {
          match: { cmd: "/jspf/depcruise.js" },
          stdout: cruiseOutput(unparsed),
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

void test("a package of only TypeScript files is examined, and its cycle is a Finding with both files", async (t) => {
  const { r, s } = await runCycles(t, []);

  const e = s.checks.find((c) => c.check_id === "modules.cycles");
  assert.equal(e?.status, "completed", e?.reason ?? undefined);
  const cycle = ruleFindings(s, "modules.cycles", "circular-import");
  assert.deepEqual(
    cycle.map((f) => f.locations.map((l) => l.path)),
    [["src/customers.ts", "src/orders.ts"]],
  );
  assert.equal(r.code, 0, r.stderr);
});

void test("a TypeScript file that could not be parsed ends the Check partial and the Report names it", async (t) => {
  const { s } = await runCycles(t, ["src/orders.ts"]);

  const e = s.checks.find((c) => c.check_id === "modules.cycles");
  assert.equal(e?.status, "partial");
  assert.equal(e.reason_code, "files_not_parsed");
  const l = s.limitations.find(
    (x) =>
      x.check_id === "modules.cycles" && x.reason_code === "files_not_parsed",
  );
  assert.ok(l, JSON.stringify(s.limitations));
  assert.ok(l.message.includes("src/orders.ts"), l.message);
  assert.equal(
    ruleFindings(s, "modules.cycles", "circular-import").length,
    1,
    "what was read stays",
  );
});
