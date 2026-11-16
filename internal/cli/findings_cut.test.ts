// Seam A with the stand-in docker (spec 25, ticket 08, finding Q14): every Check
// that finds more Findings than the Report keeps cuts them the same way. It
// keeps 2,000, ends `partial` with the reason code `findings_cut`, names the
// number it kept and the number it left out in the Limitation `findings_cut`,
// and the Report says that it does not hold every Finding
// (`report_completeness.all_findings_included`).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { findingsOf, lintReport, oneExecution } from "./lint.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const over = 5;
const kept = 2000;

/** completeness is the part of report.json that says whether all Findings are in. */
function allFindingsIncluded(r: StandInRun): boolean {
  const s = lintReport(r) as unknown as {
    report_completeness: { all_findings_included: boolean };
  };
  return s.report_completeness.all_findings_included;
}

/** assertCut is what every Check that cut its Findings shows to a user. */
function assertCut(r: StandInRun, check: string): void {
  const s = lintReport(r);
  const e = oneExecution(s, check);
  assert.equal(e.status, "partial", e.reason ?? "");
  assert.equal(e.reason_code, "findings_cut", e.reason ?? "");
  assert.equal(findingsOf(s, check).length, kept);
  const cut = s.limitations.filter(
    (l) => l.check_id === check && l.reason_code === "findings_cut",
  );
  assert.equal(cut.length, 1, JSON.stringify(s.limitations));
  assert.match(
    cut[0]?.message ?? "",
    new RegExp(`keeps .*${String(kept)} .*; ${String(over)} more were found`),
  );
  assert.equal(allFindingsIncluded(r), false);
}

const tscLines = (n: number): string =>
  Array.from(
    { length: n },
    (_, i) =>
      `src/handler.js(${String(i + 1)},1): error TS7006: Parameter 'p${String(i)}' implicitly has an 'any' type.\n`,
  ).join("");

void test("types.javascript keeps 2,000 type errors, is partial with findings_cut and says how many it left out", async (t: TestContext) => {
  const original = copyProject(t, "typed-js-handlers");
  const r = await standInRun(
    t,
    ["test", original, "--only", "types.javascript"],
    {
      containers: [
        {
          match: { cmd: "typescript7/bin/tsc" },
          exit: 2,
          stdout: tscLines(kept + over),
        },
      ],
    },
  );

  assertCut(r, "types.javascript");
});

void test("types.strictness keeps 2,000 strict-mode errors, is partial with findings_cut and keeps its metrics", async (t: TestContext) => {
  const original = copyProject(t, "typed-js-handlers");
  const coverage = JSON.stringify({ correctCount: 10, totalCount: 20 });
  const r = await standInRun(
    t,
    ["test", original, "--only", "types.strictness"],
    {
      containers: [
        { match: { name: "strictness-basic-c-0002" }, exit: 0, stdout: "" },
        {
          match: { name: "strictness-strict-c-0002" },
          exit: 2,
          stdout: tscLines(kept + over),
        },
        { match: { name: "coverage-source-c-0002" }, stdout: coverage },
        { match: { name: "coverage-tests-c-0002" }, stdout: coverage },
      ],
    },
  );

  assertCut(r, "types.strictness");
  const metrics = lintReport(r).metrics.filter(
    (m) => m.check_id === "types.strictness",
  );
  assert.equal(
    metrics.find((m) => m.name === "strict_gap_errors")?.value,
    kept + over,
    "the metric counts every error",
  );
  assert.equal(
    metrics.find((m) => m.name === "type_coverage_percent")?.value,
    50,
  );
});

void test("quality.unused keeps 2,000 Findings of Knip, is partial with findings_cut and says how many it left out", async (t: TestContext) => {
  const original = copyProject(t, "typed-js-handlers");
  const exports = Array.from({ length: kept + over }, (_, i) => ({
    name: `unused${String(i)}`,
    line: i + 1,
    col: 1,
  }));
  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { cmd: "knip/bin/knip.js" },
          stdout: JSON.stringify({
            issues: [{ file: "src/handler.js", exports }],
          }),
        },
      ],
    },
  );

  assertCut(r, "quality.unused");
});

void test("modules.cycles keeps 2,000 Findings of dependency-cruiser, is partial with findings_cut and says how many it left out", async (t: TestContext) => {
  const original = copyProject(t, "entry-point-wrappers");
  const violations = Array.from({ length: kept + over }, (_, i) => {
    const file = `src/m${String(i).padStart(4, "0")}.js`;
    return {
      rule: "no-circular",
      from: file,
      to: file,
      specifier: "./",
      cycle: [file],
    };
  });
  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,modules.cycles"],
    {
      containers: [
        {
          match: { cmd: "/jspf/depcruise.js" },
          stdout: JSON.stringify({
            version: "18.7.0",
            total_cruised: kept + over,
            violations,
            unresolved: [],
            error: "",
          }),
        },
      ],
    },
  );

  assertCut(r, "modules.cycles");
});

void test("quality.clones keeps the 2,000 largest clones, is partial with findings_cut and says how many it left out", async (t: TestContext) => {
  const original = copyProject(t, "quality-signals");
  const clones = Array.from({ length: kept + over }, (_, i) => {
    const lines = 10 + (i % 50);
    return {
      first: { path: "src/order.js", start: i + 1, end: i + lines },
      second: { path: "src/invoice.js", start: i + 1, end: i + lines },
      lines,
      tokens: lines * 6,
      fragment: `clone number ${String(i)}`,
    };
  });
  const group = (name: string, list: unknown[]): unknown => ({
    name,
    files: 2,
    percentage: 50,
    duplicated_lines: 0,
    lines: 0,
    clones: list,
    error: "",
  });
  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.clones"],
    {
      containers: [
        {
          match: { cmd: "/jspf/clones.js" },
          stdout: JSON.stringify({
            version: "5.4.2",
            groups: [group("source", clones), group("test", [])],
          }),
        },
      ],
    },
  );

  assertCut(r, "quality.clones");
});

void test("a Check that cuts nothing stays completed and the Report holds every Finding", async (t: TestContext) => {
  const original = copyProject(t, "typed-js-handlers");
  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { cmd: "knip/bin/knip.js" },
          stdout: JSON.stringify({
            issues: [
              {
                file: "src/handler.js",
                exports: [{ name: "a", line: 1, col: 1 }],
              },
            ],
          }),
        },
      ],
    },
  );

  const e = oneExecution(lintReport(r), "quality.unused");
  assert.equal(e.status, "completed", e.reason ?? "");
  assert.equal(allFindingsIncluded(r), true);
});
