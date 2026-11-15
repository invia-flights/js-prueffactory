import assert from "node:assert/strict";
import { test } from "node:test";

import { finalize } from "../resultset/finalize.ts";
import { finding } from "../resultset/resultsettest/findings.testutil.ts";
import { minimal } from "../resultset/resultsettest/sample.testutil.ts";
import {
  Applicable,
  type Finding,
  type Set,
  StatusCompleted,
} from "../resultset/types.ts";
import { newExecution } from "../resultset/zero.ts";
import { md, section } from "./render.testutil.ts";

// What report.md shows plus what its closing line leaves out equals what the
// Check found, and a closing line never names a Finding of another Check.

const idPattern = /F-\d{4}/;

function inOtherCheck(f: Finding, id: string): Finding {
  f.check_id = "package.manifest";
  f.execution_id = id;
  f.rule_id = "ManifestProblem";
  return f;
}

/** twoChecks has n Findings in syntax.parse and m in package.manifest. */
function twoChecks(n: number, m: number, gate: boolean): Set {
  const s = minimal();
  s.checks.push(
    newExecution({
      id: "tmp-m",
      check_id: "package.manifest",
      family: "package",
      context_id: "C-0002",
      selected: true,
      applicability: Applicable,
      status: StatusCompleted,
    }),
  );
  for (let i = 0; i < n; i++) {
    s.findings.push(
      finding(
        `src/f${String(i).padStart(3, "0")}.js`,
        `Syntax ${String(i)}`,
        gate,
      ),
    );
  }
  // The paths of the second Check sort between those of the first, so the IDs
  // of the two Checks interleave.
  for (let i = 0; i < m; i++) {
    s.findings.push(
      inOtherCheck(
        finding(
          `src/f${String(40 + i * 3).padStart(3, "0")}x.js`,
          `Manifest ${String(i)}`,
          gate,
        ),
        "tmp-m",
      ),
    );
  }
  finalize(s);
  return s;
}

/** perCheck reads the bullets and the closing line under each Check heading. */
function perCheck(
  out: string,
): Map<string, { shown: number; left: number; lines: string[] }> {
  const result = new Map<
    string,
    { shown: number; left: number; lines: string[] }
  >();
  let cur: { shown: number; left: number; lines: string[] } | undefined;
  for (const line of section(out, "## Findings").split("\n")) {
    const h = /^#### (.*)$/.exec(line);
    if (h !== null) {
      cur = { shown: 0, left: 0, lines: [] };
      result.set(h[1] ?? "", cur);
    } else if (cur !== undefined && line.startsWith("- F-")) {
      cur.shown++;
    } else if (cur !== undefined && line.startsWith("- ... and ")) {
      cur.lines.push(line);
      cur.left += Number(/^- \.\.\. and (\d+) more/.exec(line)?.[1] ?? "NaN");
    }
  }
  return result;
}

test("Findings shown plus Findings left out equal the Check's total, with no ID of another Check", () => {
  const s = twoChecks(85, 10, false);
  const checks = perCheck(md(s));
  assert.deepEqual([...checks.keys()].sort(), [
    "package.manifest",
    "syntax.parse",
  ]);
  for (const [check, total] of [
    ["syntax.parse", 85],
    ["package.manifest", 10],
  ] as const) {
    const c = checks.get(check);
    assert.ok(c);
    assert.equal(c.shown + c.left, total, check);
    for (const line of c.lines) {
      assert.doesNotMatch(line, idPattern, `${check}: ${line}`);
    }
  }
  assert.equal(checks.get("syntax.parse")?.shown, 50);
  assert.equal(checks.get("syntax.parse")?.left, 35);
  assert.equal(checks.get("package.manifest")?.left, 0);
});

test("a Check with 60 Gates shows 50 and says how many it left out and where they are", () => {
  const s = twoChecks(60, 0, true);
  const out = md(s);
  const gates = section(out, "## Gates");
  assert.equal(
    gates.split("\n").filter((l) => l.startsWith("| F-")).length,
    50,
  );
  const lines = gates.split("\n").filter((l) => l.startsWith("- ... and "));
  assert.equal(lines.length, 1);
  assert.match(
    lines[0] ?? "",
    /^- \.\.\. and 10 more Gates of `syntax\.parse`/,
  );
  assert.match(lines[0] ?? "", /report\.json/);
  assert.doesNotMatch(lines[0] ?? "", idPattern);
});
