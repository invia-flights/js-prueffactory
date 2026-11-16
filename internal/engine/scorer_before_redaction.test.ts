import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { background } from "../gocompat/context.ts";
import {
  evidenceAdvisorySeverity,
  evidenceDependencyScope,
  metricFunctionsAbovePrefix,
  ruleFlakyTest,
} from "../checks/names.ts";
import type { Check } from "../checks/check.ts";
import {
  type Benchmark,
  type ExecStatus,
  type Metric,
  type Finding,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
} from "../resultset/types.ts";
import { newEvidence, newFinding, newMetric } from "../resultset/zero.ts";
import type { Snapshot } from "../snapshot/snapshot.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { write } from "../writer/writer.ts";
import { assemble, finishReport } from "./assemble.ts";
import {
  contextWithID,
  entry,
  executeOne,
  fakeCheck,
  planned,
  runState,
  selection,
} from "./engine.testutil.ts";
import type { RunState } from "./engine.ts";

// The Benchmark section reads what the Checks measured, not what redaction
// made of it (spec 20, ticket 03; findings S2 and S15): no text of the project
// can change a part, whatever it registers as a secret.

function advisory(severity: string, scope: string): Finding {
  return newFinding({
    check_id: "security.dependencies",
    rule_id: "advisory",
    title: "an advisory",
    message: `a ${scope} dependency is affected (advisory severity ${severity})`,
    // The closed fields the Check sets (spec 20, ticket 04); the Evidence
    // items below are for readers, and redaction may replace them.
    advisory_severity: severity,
    dependency_scope: scope,
    evidence: [
      newEvidence({ kind: evidenceAdvisorySeverity, text: severity }),
      newEvidence({ kind: evidenceDependencyScope, text: scope }),
    ],
  });
}

function flaky(n: number): Finding {
  return newFinding({
    check_id: "tests.flaky",
    rule_id: ruleFlakyTest,
    title: `flaky test ${String(n)}`,
    message: "passes on the second try",
  });
}

/** assembled runs the engine's steps from the results of the Checks to the finished Report. */
async function assembled(
  t: TestContext,
  checks: {
    id: string;
    findings: Finding[];
    metrics?: Metric[];
    status?: ExecStatus;
    context?: string;
  }[],
  register: (r: RunState) => void,
): Promise<{
  benchmark: Benchmark;
  findings: Finding[];
  text: () => string;
}> {
  const r = runState(t, { command: "benchmark" });
  register(r);
  let n = 0;
  for (const c of checks) {
    const check: Check = fakeCheck({
      status: c.status ?? StatusCompleted,
      findings: c.findings,
      metrics: c.metrics ?? [],
    });
    r.results.push(
      await executeOne(
        r,
        planned({
          key: `x${String((n += 1))}`,
          entry: entry(c.id),
          check,
          context: contextWithID(c.context ?? "C-0002"),
        }),
      ),
    );
  }
  if (r.snap === null || r.proj === null) {
    throw new Error("runState gives a Snapshot and a Project");
  }
  for (const id of new Set(checks.map((c) => c.context ?? "C-0002"))) {
    r.proj.contexts.push(contextWithID(id));
  }
  const snap = {
    algorithm: "test",
    dir: r.snap.dir,
    hash: "0".repeat(64),
    fileCount: 0,
    excluded: [],
  } as unknown as Snapshot;
  const set = await assemble(
    r,
    background(),
    snap,
    r.proj,
    selection({ effective: checks.map((c) => c.id) }),
  );
  finishReport(r, set);
  return {
    benchmark: set.benchmark,
    findings: set.findings,
    text: () => {
      const dir = join(tempDir(t), "report");
      write(dir, set, { json: true, markdown: true });
      return ["report.json", "report.md"]
        .map((name) => readFileSync(join(dir, name), "utf8"))
        .join("\n");
    },
  };
}

function part(b: Benchmark, id: string) {
  const found = b.areas.flatMap((a) => a.parts).find((p) => p.id === id);
  assert.ok(found, `the Benchmark section has the part ${id}`);
  return found;
}

const dependencies = () => [
  {
    id: "security.dependencies",
    findings: [advisory("high", "prod"), advisory("critical", "prod")],
  },
];

test("words in .env that equal an advisory severity leave the Vulnerabilities part as measured", async (t) => {
  const plain = await assembled(t, dependencies(), () => undefined);
  const withEnv = await assembled(t, dependencies(), (r) => {
    r.env.take(
      ".env",
      new Map([
        ["AUTH_LEVEL", "high"],
        ["KEY_ROTATION", "critical"],
      ]),
    );
  });
  // critical 10 + high 5, both production dependencies.
  assert.equal(part(plain.benchmark, "vulnerabilities").raw_value, 15);
  assert.equal(part(withEnv.benchmark, "vulnerabilities").raw_value, 15);
  assert.deepEqual(withEnv.benchmark, plain.benchmark);
});

test("the Report still shows [REDACTED] in the Evidence where a registered value stood", async (t) => {
  const got = await assembled(t, dependencies(), (r) => {
    r.env.take(
      ".env",
      new Map([
        ["AUTH_LEVEL", "high"],
        ["KEY_ROTATION", "critical"],
      ]),
    );
  });
  const severities = got.findings
    .flatMap((f) => f.evidence)
    .filter((e) => e.kind === evidenceAdvisorySeverity)
    .map((e) => e.text);
  assert.deepEqual(severities.sort(), ["[REDACTED]", "[REDACTED]"]);
});

test("an .npmrc token equal to a rule ID leaves the Flaky tests part as measured", async (t) => {
  const checks = () => [{ id: "tests.flaky", findings: [flaky(1), flaky(2)] }];
  const plain = await assembled(t, checks(), () => undefined);
  const withToken = await assembled(t, checks(), (r) => {
    r.redactor.addFrom(".npmrc", ruleFlakyTest);
  });
  assert.equal(part(plain.benchmark, "flaky_tests").raw_value, 2);
  assert.equal(part(withToken.benchmark, "flaky_tests").raw_value, 2);
  assert.deepEqual(withToken.benchmark, plain.benchmark);
  assert.deepEqual(
    withToken.findings.map((f) => f.rule_id),
    ["[REDACTED]", "[REDACTED]"],
  );
});

test("the Benchmark section does not depend on the order in which the Checks finished", async (t) => {
  // The scorer reads the set before finalize sorted it; the reason of an
  // unknown part names the first execution in report order.
  const two = (): Parameters<typeof assembled>[1] => [
    {
      id: "security.dependencies",
      findings: [],
      status: StatusPartial,
      context: "C-0003",
    },
    {
      id: "security.dependencies",
      findings: [],
      status: StatusToolError,
      context: "C-0002",
    },
    { id: "tests.flaky", findings: [flaky(1), flaky(2)] },
  ];
  const forward = await assembled(t, two(), () => undefined);
  const backward = await assembled(t, two().reverse(), () => undefined);
  assert.equal(part(forward.benchmark, "vulnerabilities").state, "unknown");
  assert.equal(
    part(forward.benchmark, "vulnerabilities").reason,
    "tool_error (and 1 more)",
  );
  assert.deepEqual(backward.benchmark, forward.benchmark);
});

test("a registered token in the reason of a Metric reaches no file through the side indicators, and the score stays", async (t) => {
  // The side indicators of the Benchmark section quote Metric names, units
  // and reasons, so they are built from the finished, redacted set, and a
  // registered value never reaches report.json or report.md through them.
  const token = "sk_prod_npm9f3k2x7q4"; // made up
  const checks = (): Parameters<typeof assembled>[1] => [
    {
      id: "quality.metrics",
      findings: [],
      metrics: [
        newMetric({
          name: `${metricFunctionsAbovePrefix}10`,
          value: 3,
          unit: "functions",
        }),
        newMetric({
          name: `${metricFunctionsAbovePrefix}20`,
          value: null,
          reason: `could not read ${token}`,
          unit: "functions",
        }),
      ],
    },
    { id: "tests.flaky", findings: [] },
  ];
  const plain = await assembled(t, checks(), () => undefined);
  const withToken = await assembled(t, checks(), (r) => {
    r.redactor.addFrom(".npmrc", token);
  });
  assert.ok(plain.text().includes(token), "the plain Run does show the value");
  assert.ok(!withToken.text().includes(token), "a registered value is gone");
  assert.ok(
    withToken.benchmark.side_indicators.some((i) =>
      i.id.startsWith("complexity."),
    ),
    "the Metric indicators are still there",
  );
  assert.ok(
    withToken.benchmark.side_indicators.some(
      (i) => i.reason?.includes("[REDACTED]") === true,
    ),
    "the indicator quotes the redacted reason",
  );
  assert.equal(withToken.benchmark.score, plain.benchmark.score);
  assert.deepEqual(withToken.benchmark.areas, plain.benchmark.areas);
  assert.equal(withToken.benchmark.verdict, plain.benchmark.verdict);
});

test("finishReport of a benchmark Run that never measured ends as an internal error, not as a score from the redacted set", async (t) => {
  const r = runState(t, { command: "benchmark" });
  if (r.snap === null || r.proj === null) {
    throw new Error("runState gives a Snapshot and a Project");
  }
  const snap = {
    algorithm: "test",
    dir: r.snap.dir,
    hash: "0".repeat(64),
    fileCount: 0,
    excluded: [],
  } as unknown as Snapshot;
  const set = await assemble(r, background(), snap, r.proj, selection({}));
  assert.notEqual(r.measured, null, "assemble measures a benchmark Run");

  r.measured = null;

  assert.throws(() => {
    finishReport(r, set);
  }, /internal error: the benchmark Run has no measured parts/);
});
