import assert from "node:assert/strict";
import { describe, test } from "node:test";

import * as names from "../checks/names.ts";
import {
  type Project,
  scoredProject,
} from "../resultset/resultsettest/scored.testutil.ts";
import * as types from "../resultset/types.ts";
import {
  type Benchmark,
  type ExecStatus,
  PartMeasured,
  PartProjectFault,
  PartUnknown,
  SeverityError,
} from "../resultset/types.ts";
import {
  fileCount,
  part,
  score,
  wantNull,
  wantScore,
} from "./benchmark.testutil.ts";
import { parts } from "./profile.ts";

// The exclusion property (spec 20, finding S1): leaving a scored Check out of
// the Run, or a scored Check not completing, never raises the score. The
// README says so for --exclude; this test proves it for every Check of the
// part table and every way a part becomes unknown.
//
// The test holds no Check ID and no part ID. The scored Checks come from the
// part table, the ways to end from the status words of the result set, and
// the Findings from the rule IDs and Metric names the Checks export. A part
// that is added to the table is covered with no new case; one that this
// generator cannot hit fails "the set with Findings hits every part" below.

/** scoredChecks are the Checks of the part table, once each. */
const scoredChecks: readonly string[] = [
  ...new globalThis.Set(parts.flatMap((p) => p.checks)),
];

/**
 * rulePool holds every rule ID the Checks export, and one rule that no part
 * selects on. A Finding of each of them, at the severity error and in Source
 * code, is one the scorer counts in whichever part reads its Check.
 */
const rulePool: readonly string[] = [
  "generic-rule",
  ...Object.entries(names)
    .filter(
      ([name, value]) => name.startsWith("rule") && typeof value === "string",
    )
    .map(([, value]) => value as string),
];

/** EndWith changes one scored Check of a set so that it did not measure. */
type EndWith = (p: Project, check: string) => void;

/**
 * endings are the ways a part becomes unknown: the Check is deselected, or
 * its execution ends in a status other than completed.
 */
const endings: readonly (readonly [name: string, end: EndWith])[] = [
  [
    "deselected",
    (p, c) => {
      p.deselect(c);
    },
  ],
  [
    "deselected by --fast",
    (p, c) => {
      p.deselectByFast(c);
    },
  ],
  [
    "timed_out",
    (p, c) => {
      p.status(c, types.StatusTimedOut, "timed_out");
    },
  ],
  [
    "partial",
    (p, c) => {
      p.status(c, types.StatusPartial, "files_not_parsed");
    },
  ],
  [
    "blocked",
    (p, c) => {
      p.status(c, types.StatusBlocked, "install_failed");
    },
  ],
  [
    "unsupported",
    (p, c) => {
      p.status(c, types.StatusUnsupported, "test_runner_not_implemented");
    },
  ],
  [
    "budget_exhausted",
    (p, c) => {
      p.status(c, types.StatusBudgetExhausted, "budget_exhausted");
    },
  ],
  [
    "cancelled",
    (p, c) => {
      p.status(c, types.StatusCancelled, "");
    },
  ],
  [
    "tool_error",
    (p, c) => {
      p.status(c, types.StatusToolError, "tool_output_unreadable");
    },
  ],
  [
    "infrastructure_error",
    (p, c) => {
      p.status(c, types.StatusInfrastructureError, "registry_unreachable");
    },
  ],
];

/**
 * Hits says where a project has Findings: the Checks that report every rule of
 * the pool and a Metric of every kind a part reads, and whether the project's
 * own counts (failing tests, Suppressions) are bad. Where it says nothing, the
 * Checks are clean.
 */
interface Hits {
  readonly checks: ReadonlySet<string>;
  readonly inventory: boolean;
}

const noHits: Hits = { checks: new globalThis.Set(), inventory: false };
const everywhere: Hits = {
  checks: new globalThis.Set(scoredChecks),
  inventory: true,
};

/** hitsOnlyIn has Findings only in the parts of one area. */
function hitsOnlyIn(area: string): Hits {
  return {
    checks: new globalThis.Set(
      parts.filter((p) => p.area === area).flatMap((p) => p.checks),
    ),
    inventory: false,
  };
}

/**
 * wholeSet builds the project in which every scored Check ran and completed
 * with something to examine, with Findings where hits says. With Findings
 * everywhere, every part scores below 100.
 */
function wholeSet(hits: Hits): Project {
  const p = scoredProject();
  const have = new globalThis.Set(p.set.checks.map((e) => e.check_id));
  for (const check of scoredChecks) {
    if (have.has(check)) {
      p.applicable(check);
    } else {
      p.addExecution(check, "C-0002");
    }
  }
  if (hits.inventory) {
    p.testFiles(fileCount("test/a.test.js", 4, 2, 0));
    p.set.inventory.suppressions = [
      { kind: "eslint-disable", file_class: "source", count: 40 },
    ];
  }
  for (const check of hits.checks) {
    for (const rule of rulePool) {
      p.add(check, rule, false, (f) => {
        f.severity = SeverityError;
      });
    }
    p.metric(check, names.metricTypeCoveragePercent, 40, "percent");
    p.metric(check, names.metricTypeCoverageIdentifiers, 100, "identifiers");
  }
  return p;
}

/**
 * setWithout is wholeSet with one Check ended. A Check that was deselected
 * has no Findings and no Metrics, as in a real Run.
 */
function setWithout(hits: Hits, check: string, end: EndWith): Project {
  const p = wholeSet(hits);
  end(p, check);
  const e = p.execution(check);
  if (!e.selected) {
    p.set.findings = p.set.findings.filter((f) => f.check_id !== check);
    p.set.metrics = p.set.metrics.filter((m) => m.check_id !== check);
  }
  return p;
}

function benchmarkOf(p: Project): Benchmark {
  return score(p).benchmark;
}

/**
 * variants are the projects the property is tried on. A project with Findings
 * in one area only has areas that score apart, so that dropping one of them
 * from the mean would move the score; with Findings everywhere all areas are
 * at the bottom together.
 */
const variants: readonly (readonly [name: string, hits: Hits])[] = [
  ["a clean project", noHits],
  ["a project with Findings in every part", everywhere],
  ...[...new globalThis.Set(parts.map((p) => p.area))].map(
    (area) =>
      [
        `a project with Findings only in area ${area}`,
        hitsOnlyIn(area),
      ] as const,
  ),
];

describe("leaving a scored Check out never raises the score", () => {
  for (const [variant, hits] of variants) {
    describe(variant, () => {
      const full = benchmarkOf(wholeSet(hits));

      test("the full set has a single score equal to both ends of its range", () => {
        assert.notEqual(full.score, null);
        assert.ok(full.range !== null);
        assert.equal(full.range.low, full.score);
        assert.equal(full.range.high, full.score);
      });

      for (const check of scoredChecks) {
        for (const [ending, end] of endings) {
          test(`${check} ending ${ending}`, () => {
            const b = benchmarkOf(setWithout(hits, check, end));
            assert.ok(full.score !== null && full.range !== null);
            if (b.score !== null) {
              assert.ok(
                b.score <= full.score,
                `${check} ending ${ending} raises the score from ${String(full.score)} to ${String(b.score)}`,
              );
            }
            assert.ok(
              b.range !== null &&
                b.range.low <= full.score &&
                full.score <= b.range.high,
              `${check} ending ${ending}: the range ${JSON.stringify(b.range)} lacks the full score ${String(full.score)}`,
            );
          });
        }
      }
    });
  }
});

// Go: TestADeselectedCheckIsUnknownSoNobodyRaisesAScoreByExcludingChecks. The
// case the property grew from: a secret would have scored Security 0, and
// leaving the Check out must not hide it.
test("a secret is not hidden by leaving security.secrets out", () => {
  const withSecret = scoredProject();
  withSecret.add("security.secrets", "generic-api-key", false);
  const seen = benchmarkOf(withSecret);
  wantScore("score with the secret", seen.score, 75);

  // A Check that was left out reports nothing, so the secret is not there.
  const hidden = scoredProject();
  hidden.deselect("security.secrets");
  const b = benchmarkOf(hidden);
  assert.equal(part(b, "secrets").state, PartUnknown);
  wantNull("score", b.score);
  wantScore("range low", b.range?.low, 75);
});

describe("the generator of the exclusion property", () => {
  test("the endings cover every status a Check can end in", () => {
    const statuses = Object.entries(types)
      .filter(([name]) => name.startsWith("Status"))
      .map(([, value]) => value as ExecStatus)
      .filter(
        (s) => s !== types.StatusCompleted && s !== types.StatusNotStarted,
      );
    const covered = new globalThis.Set<string>(
      endings.map(([name]) => name.split(" ").at(0) ?? ""),
    );
    for (const status of statuses) {
      assert.ok(covered.has(status), `no ending for the status ${status}`);
    }
  });

  test("the part table names at least one scored Check", () => {
    assert.ok(scoredChecks.length > 0);
  });

  test("the clean set has every part measured at 100", () => {
    for (const a of benchmarkOf(wholeSet(noHits)).areas) {
      for (const part of a.parts) {
        assert.equal(part.state, PartMeasured, `part ${part.id}`);
        assert.equal(part.score, 100, `part ${part.id}`);
      }
    }
  });

  test("the set with Findings hits every part", () => {
    for (const a of benchmarkOf(wholeSet(everywhere)).areas) {
      for (const part of a.parts) {
        // A part the project is at fault for scores 0 and is hit as well.
        assert.ok(
          part.state === PartMeasured || part.state === PartProjectFault,
          `part ${part.id} is ${part.state}`,
        );
        assert.ok(
          part.score !== null && part.score < 100,
          `part ${part.id} scores ${String(part.score)}: the generator does not hit it`,
        );
      }
    }
  });
});
