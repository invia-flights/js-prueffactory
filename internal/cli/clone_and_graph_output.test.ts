// Seam A with the stand-in docker (spec checks-find-what-they-say, ticket 15,
// finding Q6): what quality.clones and modules.cycles make of what their helpers
// print. The stand-in answers the helper container with the document the helper
// writes for the made-up scan; the helper itself is tested next to it
// (clones_helper.test.ts, clones.toolset.test.ts, modules_cycles.toolset.test.ts).
//
//   - a jscpd scan in which every group failed is a tool error, not `partial`;
//   - a jscpd report or a dependency-cruiser report that is no JSON, or JSON of
//     another shape, is tool_output_unreadable with the raw report kept;
//   - quality.clones keeps the largest 2,000 clones and says what it cut.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { findingsOf, lintReport, oneExecution } from "./lint.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { artifactText } from "./tool_failures.testutil.ts";

const clones = "quality.clones";
const cycles = "modules.cycles";

interface Group {
  name: string;
  files: number;
  percentage: number;
  duplicated_lines: number;
  lines: number;
  clones: unknown[];
  error: string;
  unreadable?: string;
  raw?: string;
}

function group(name: string, more: Partial<Group> = {}): Group {
  return {
    name,
    files: 2,
    percentage: 0,
    duplicated_lines: 0,
    lines: 0,
    clones: [],
    error: "",
    ...more,
  };
}

function cloneAnswer(groups: Group[]): string {
  return JSON.stringify({ version: "5.4.2", groups });
}

async function runClones(t: TestContext, groups: Group[]): Promise<StandInRun> {
  const original = copyProject(t, "quality-signals");
  return standInRun(t, ["test", original, "--only", clones], {
    containers: [
      { match: { cmd: "/jspf/clones.js" }, stdout: cloneAnswer(groups) },
    ],
  });
}

void test("a jscpd scan in which every group failed is a tool error that says so, not partial", async (t) => {
  const r = await runClones(t, [
    group("source", { error: "Error: boom in source" }),
    group("test", { error: "Error: boom in test" }),
  ]);

  const s = lintReport(r);
  const e = oneExecution(s, clones);
  assert.equal(e.status, "tool_error", e.reason ?? "");
  assert.equal(e.reason_code, "jscpd_failed");
  assert.match(e.reason ?? "", /jscpd failed/);
  assert.match(e.reason ?? "", /boom in source/);
  assert.match(e.reason ?? "", /boom in test/);
  assert.doesNotMatch(
    e.reason ?? "",
    /for part of the project/,
    "a scan that covered nothing is not a scan that failed for a part",
  );
  assert.deepEqual(findingsOf(s, clones), []);
  assert.equal(r.code, 2, r.stderr);
});

void test("a jscpd scan in which only one group failed stays partial and keeps the other group's Finding", async (t) => {
  const r = await runClones(t, [
    group("source", {
      percentage: 20,
      clones: [
        {
          first: { path: "src/order.js", start: 3, end: 12 },
          second: { path: "src/invoice.js", start: 3, end: 12 },
          lines: 10,
          tokens: 62,
          fragment: "function total(items) {}",
        },
      ],
    }),
    group("test", { error: "Error: boom in test" }),
  ]);

  const s = lintReport(r);
  const e = oneExecution(s, clones);
  assert.equal(e.status, "partial", e.reason ?? "");
  assert.equal(e.reason_code, "check_could_not_run_on_some_files");
  assert.match(e.reason ?? "", /failed for part of the project/);
  assert.equal(findingsOf(s, clones).length, 1);
});

for (const [what, raw, summary] of [
  ["is no JSON", "<html>502 Bad Gateway</html>\n", /not valid JSON/],
  [
    "is JSON of another shape",
    `{"results":{"duplicates":"many"}}`,
    /shape jscpd documents/,
  ],
] as const) {
  const unreadable = what === "is no JSON" ? "not_json" : "other_shape";
  void test(`a jscpd report that ${what} ends quality.clones tool_output_unreadable with the raw report kept`, async (t) => {
    const r = await runClones(t, [
      group("source", { unreadable, raw }),
      group("test", { unreadable, raw }),
    ]);

    const s = lintReport(r);
    const e = oneExecution(s, clones);
    assert.equal(e.status, "tool_error", e.reason ?? "");
    assert.equal(e.reason_code, "tool_output_unreadable");
    assert.match(e.reason ?? "", summary);
    assert.equal(e.gate, 0);
    assert.deepEqual(findingsOf(s, clones), []);
    assert.equal(artifactText(r, e, "jscpd-source.report.json"), raw);
    assert.equal(artifactText(r, e, "jscpd-test.report.json"), raw);
    assert.equal(r.code, 2, r.stderr);
  });
}

void test("a jscpd report that cannot be read for one group leaves the other group's answer: partial", async (t) => {
  const r = await runClones(t, [
    group("source", { percentage: 0 }),
    group("test", { unreadable: "not_json", raw: "oops" }),
  ]);

  const e = oneExecution(lintReport(r), clones);
  assert.equal(e.status, "partial", e.reason ?? "");
  assert.equal(e.reason_code, "tool_output_unreadable");
  assert.equal(artifactText(r, e, "jscpd-test.report.json"), "oops");
});

void test("an answer with 5,000 clones keeps the 2,000 largest, says what it cut and lists the Report as not complete", async (t) => {
  // Clone i has 10 + i % 50 lines: 100 clones of each size from 10 to 59, so
  // the 2,000 largest are exactly the sizes 40 to 59.
  const blocks = Array.from({ length: 5000 }, (_, i) => {
    const lines = 10 + (i % 50);
    return {
      first: { path: "src/order.js", start: i + 1, end: i + lines },
      second: { path: "src/invoice.js", start: i + 1, end: i + lines },
      lines,
      tokens: lines * 6,
      fragment: `clone number ${String(i)}`,
    };
  });
  const r = await runClones(t, [
    group("source", { percentage: 50, clones: blocks }),
    group("test"),
  ]);

  const s = lintReport(r);
  const e = oneExecution(s, clones);
  const found = findingsOf(s, clones);
  assert.equal(found.length, 2000);
  const sizes = found.map((f) => {
    const m = /\((\d+) lines,/.exec(f.message);
    assert.ok(m?.[1], f.message);
    return Number(m[1]);
  });
  assert.equal(Math.min(...sizes), 40, "the smaller clones are the ones cut");
  assert.equal(e.status, "partial", e.reason ?? "");
  assert.equal(e.reason_code, "findings_cut");
  const cut = s.limitations.filter(
    (l) => l.check_id === clones && l.reason_code === "findings_cut",
  );
  assert.equal(cut.length, 1);
  assert.match(cut[0]?.message ?? "", /3000 more were found/);
  assert.equal(r.code, 2, "a partial Check makes the Run incomplete");
});

// --- modules.cycles: the dependency-cruiser report ---

for (const [what, unreadable, raw, summary] of [
  ["is no JSON", "not_json", "Error: cannot cruise\n", /not valid JSON/],
  [
    "is JSON of another shape",
    "other_shape",
    `{"modules":"none"}`,
    /shape dependency-cruiser documents/,
  ],
] as const) {
  void test(`a dependency-cruiser report that ${what} ends modules.cycles tool_output_unreadable with the raw report kept`, async (t) => {
    const original = copyProject(t, "entry-point-wrappers");
    const r = await standInRun(
      t,
      ["test", original, "--only", `package.install,${cycles}`],
      {
        containers: [
          {
            match: { cmd: "/jspf/depcruise.js" },
            stdout: JSON.stringify({
              version: "",
              total_cruised: 0,
              violations: [],
              unresolved: [],
              error: "",
              unreadable,
              raw,
            }),
          },
        ],
      },
    );

    const s = lintReport(r);
    const e = oneExecution(s, cycles);
    assert.equal(e.status, "tool_error", e.reason ?? "");
    assert.equal(e.reason_code, "tool_output_unreadable");
    assert.match(e.reason ?? "", summary);
    assert.equal(e.gate, 0);
    assert.deepEqual(findingsOf(s, cycles), []);
    assert.equal(artifactText(r, e, "cruise.report.json"), raw);
    assert.equal(r.code, 2, r.stderr);
  });
}
