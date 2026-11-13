import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { apply } from "../benchmark/score.ts";
import { formatFloatFixed } from "../gocompat/fmt.ts";
import { goldenScored } from "../resultset/helpers.testutil.ts";
import { noPackageFound, runLimitation } from "../resultset/run_limitations.ts";
import { minimal } from "../resultset/resultsettest/sample.testutil.ts";
import {
  advisoryMods,
  type Project,
  scoredProject,
} from "../resultset/resultsettest/scored.testutil.ts";
import {
  type Set,
  StatusInfrastructureError,
  StatusPartial,
  StatusTimedOut,
  StatusUnsupported,
} from "../resultset/types.ts";
import { validate as validateRules } from "../resultset/validate.ts";
import { validate } from "../schema/schema.ts";
import { json } from "./json.ts";
import { gaps, md, section } from "./render.testutil.ts";

/** benchmarkSet scores the clean project after mutate changed it. */
function benchmarkSet(mutate: ((p: Project) => void) | null): Set {
  const p = scoredProject();
  mutate?.(p);
  const s = p.done();
  apply(s);
  assert.deepEqual(validateRules(s), [], "fixture is inconsistent");
  return s;
}

/** benchmarkSection returns the text of the "Benchmark" section of report.md. */
function benchmarkSection(s: Set): string {
  const text = md(s);
  const start = text.indexOf("\n## Benchmark\n");
  assert.ok(start >= 0, "no Benchmark section");
  let rest = text.slice(start + 1);
  const end = rest.slice("## Benchmark\n".length).indexOf("\n## ");
  if (end >= 0) {
    rest = rest.slice(0, "## Benchmark\n".length + end);
  }
  return rest;
}

function lineWith(text: string, needle: string): string {
  return text.split("\n").find((l) => l.includes(needle)) ?? "";
}

// Go: TestTestModeStillSaysNoScoreWasComputed.
test("test mode still says no score was computed", () => {
  const got = benchmarkSection(minimal());
  assert.ok(got.includes("No Benchmark score computed in test mode"), got);
  assert.ok(!got.includes("fingerprint"), got);
});

// Go: TestADroppedPartAndADroppedAreaAreMarked.
test("a dropped part is marked", () => {
  const row = lineWith(
    benchmarkSection(goldenScored("benchmark-pass")),
    "Helm",
  );
  assert.ok(row.includes("not applicable"), row);
});

// Go: TestMarkdownAndJSONAgreeOnTheScoreTheRangeAndTheVerdict.
describe("report.md and report.json agree on score, range and Verdict", () => {
  const variants: Record<string, () => Set> = {
    pass: () => benchmarkSet(null),
    fail: () =>
      benchmarkSet((p) => {
        p.add("syntax.parse", "SyntaxError", true);
      }),
    incomplete: () =>
      benchmarkSet((p) => {
        p.status(
          "security.dependencies",
          StatusInfrastructureError,
          "advisory_database_unavailable",
        );
      }),
    "golden benchmark-pass": () => goldenScored("benchmark-pass"),
    "golden benchmark-fail": () => goldenScored("benchmark-fail"),
    "golden benchmark-incomplete": () => goldenScored("benchmark-incomplete"),
  };
  for (const [name, build] of Object.entries(variants)) {
    test(name, () => {
      const s = build();
      const data = json(s);
      assert.deepEqual(validate(data), []);
      const doc = JSON.parse(Buffer.from(data).toString("utf8")) as {
        benchmark: {
          score: number | null;
          verdict: string;
          range: { low: number; high: number };
        };
      };
      const got = benchmarkSection(s);
      const b = doc.benchmark;
      assert.ok(got.includes(`Verdict: **${b.verdict}**`), got);
      if (b.score !== null) {
        assert.ok(got.includes(`${formatFloatFixed(b.score, 1)} of 100`));
      } else {
        assert.ok(
          got.includes(
            `Range: ${formatFloatFixed(b.range.low, 1)} to ${formatFloatFixed(b.range.high, 1)}`,
          ),
          got,
        );
      }
    });
  }
});

// Go: TestBothReportsSayWhetherFastWasUsedAndWhereTheBudgetCameFrom.
test("both reports say whether --fast was used and where the Budget came from", () => {
  for (const fast of [false, true]) {
    const s = goldenScored("benchmark-pass");
    s.selection.fast = fast;
    if (fast) {
      s.run.budget_seconds = 1800;
      s.run.budget_source = "fast_default";
    }
    const doc = JSON.parse(Buffer.from(json(s)).toString("utf8")) as {
      selection: { fast: boolean };
      run: { budget_source: string };
    };
    assert.equal(doc.selection.fast, fast);
    const text = md(s);
    if (fast) {
      assert.ok(text.includes("(fast_default)"));
      assert.equal(doc.run.budget_source, "fast_default");
    }
    assert.ok(text.includes(`- \`--fast\`: ${fast ? "yes" : "no"}`));
  }
});

// Go: TestProjectAndToolTextInTheBenchmarkSectionCannotBreakTheTables.
test("project and tool text in the Benchmark section cannot break the tables", () => {
  const s = goldenScored("benchmark-pass");
  const hostile = "x|y <script>alert(1)</script>\n# not a heading";
  const part = s.benchmark.areas[0]?.parts[0];
  const indicator = s.benchmark.side_indicators[0];
  assert.ok(part && indicator);
  part.reason = hostile;
  indicator.reason = hostile;
  const got = benchmarkSection(s);
  assert.ok(!got.includes("<script>"), got);
  assert.ok(!got.includes("\n# not a heading"), got);
});

// Go: TestAReportInBenchmarkModeNamesTheCommandAndKeepsEverythingElse.
test("a benchmark mode Report names the command and keeps every section", () => {
  const text = md(goldenScored("benchmark-pass"));
  assert.ok(text.includes("- Command: `benchmark`"));
  for (const h of ["## Gaps", "## Summary", "## Gates", "## Inventory"]) {
    assert.ok(text.includes(h), h);
  }
  assert.notEqual(section(text, "## Benchmark"), "");
});

function assertIncludesAll(text: string, wants: readonly string[]): void {
  for (const want of wants) {
    assert.ok(
      text.includes(want),
      `the Benchmark section lacks ${JSON.stringify(want)}:\n${text}`,
    );
  }
}

// Go: TestTheMarkdownShowsScoreVerdictAreasPartsAndFingerprint.
test("the Markdown shows score, Verdict, areas, parts and fingerprint", () => {
  const s = benchmarkSet((p) => {
    p.add(
      "security.dependencies",
      "GHSA-mod",
      false,
      ...advisoryMods("moderate", "prod"),
    );
    for (let i = 0; i < 4; i++) {
      p.add("lint.correctness", "no-undef", false);
    }
  });
  const got = benchmarkSection(s);
  assert.ok(s.benchmark.fingerprint);
  assertIncludesAll(got, [
    "benchmark-v2-uncalibrated",
    "uncalibrated",
    "**Score: 93.9 of 100**",
    "Verdict: **pass**",
    "| Tests | 40 |",
    "| Validity | 20 |",
    "| Security | 25 |",
    "| Code correctness | 15 |",
    "Correctness lint",
    "Vulnerabilities",
    "Gates: none",
    "Side indicators",
    "weight 0",
    s.benchmark.fingerprint.hash,
    "comparable only between Runs with equal fingerprints",
  ]);
  // A part row shows raw value, n_eff, x50 and score: four hits of one rule
  // are n_eff 3 and, at x50 = 10, 81.2.
  const row = lineWith(got, "Correctness lint");
  for (const cell of ["| 4 |", "| 3 |", "| 10 |", "| 81.2 |"]) {
    assert.ok(row.includes(cell), `the part row lacks ${cell}: ${row}`);
  }
});

// Go: TestWithoutASingleScoreTheMarkdownSaysSoAndShowsTheRange.
test("without a single score the Markdown says so and shows the range", () => {
  const s = benchmarkSet((p) => {
    p.status(
      "tests.existing",
      StatusUnsupported,
      "test_runner_not_implemented",
    );
  });
  assertIncludesAll(benchmarkSection(s), [
    "**Score: none**",
    "no single score",
    "Range: 60.0 to 100.0",
    "Verdict: **incomplete**",
    "unsupported: test_runner_not_implemented",
    "unknown",
  ]);
});

// Go: TestTheMarkdownNamesFastWhenItIsWhyThereIsNoSingleScore.
test("the Markdown names --fast when it is why there is no single score", () => {
  const s = benchmarkSet((p) => {
    p.deselectByFast("tests.existing");
  });
  assert.equal(s.benchmark.score, null, "a Tests part is unknown");
  assertIncludesAll(benchmarkSection(s), [
    "**Score: none**",
    "no single score",
    "`--fast`",
    "deselected by --fast",
  ]);

  // A Check left out by --exclude is not blamed on --fast, and a --fast Run
  // whose parts are all measured says nothing about it.
  const excluded = benchmarkSection(
    benchmarkSet((p) => {
      p.deselect("tests.existing");
    }),
  );
  assert.ok(!excluded.includes("--fast"), excluded);
  const fastButMeasured = benchmarkSection(
    benchmarkSet((p) => {
      p.set.selection.fast = true;
      p.set.selection.is_standard_scope = false;
    }),
  );
  assert.ok(!fastButMeasured.includes("no single score"), fastButMeasured);
  assert.ok(!fastButMeasured.includes("--fast"), fastButMeasured);
});

// Spec 20, S1: a Check of Code correctness that did not complete takes the
// single score away, and the sentence under "Score: none" names every unknown
// part with its area and reason code. The text is built from the Benchmark
// section: it holds no area name, part or threshold of its own.
describe("the sentence under Score: none names the unknown parts", () => {
  test("one part of Code correctness left out by --exclude", () => {
    const s = benchmarkSet((p) => {
      p.deselect("lint.correctness");
    });
    const got = benchmarkSection(s);
    assertIncludesAll(got, ["**Score: none**", "no single score"]);
    assert.ok(!got.includes("80%"), got);
    assert.ok(!got.includes("less than"), got);
    assert.ok(
      got.includes("- Code correctness, Correctness lint: `deselected`"),
      got,
    );
    assert.ok(!got.includes("`--fast`"), got);
  });

  test("every unknown part is named, each with its own area and reason code", () => {
    const s = benchmarkSet((p) => {
      p.status(
        "tests.existing",
        StatusUnsupported,
        "test_runner_not_implemented",
      );
      p.status("lint.correctness", StatusTimedOut, "timed_out");
      p.status("deps.engines", StatusPartial, "files_not_parsed");
    });
    const lines = benchmarkSection(s)
      .split("### Areas")[0]
      ?.split("\n")
      .filter((l) => l.startsWith("- "));
    assert.deepEqual(lines, [
      "- Tests, Pass rate: `unsupported: test_runner_not_implemented`",
      "- Code correctness, Correctness lint: `timed_out: timed_out`",
      "- Code correctness, Node compatibility: `partial: files_not_parsed`",
    ]);
  });

  test("--fast that left out a Code correctness Check is named as the reason", () => {
    const s = benchmarkSet((p) => {
      p.deselectByFast("lint.correctness");
    });
    assertIncludesAll(benchmarkSection(s), [
      "**Score: none**",
      "- Code correctness, Correctness lint: `deselected by --fast`",
      "`--fast` is the reason",
    ]);
  });

  test("a reason with Markdown in it cannot break the list", () => {
    const s = benchmarkSet((p) => {
      p.deselect("lint.correctness");
    });
    const part = s.benchmark.areas
      .flatMap((a) => a.parts)
      .find((p) => p.id === "correctness_lint");
    assert.ok(part);
    part.reason = "x|y <script>alert(1)</script>\n# not a heading";
    const got = benchmarkSection(s);
    assert.ok(
      got.includes(
        "\n- Code correctness, Correctness lint: `x|y <script>alert(1)</script> # not a heading`\n",
      ),
      got,
    );
    assert.ok(!got.includes("\n# not a heading"), got);
  });

  test("a section without a score and without an unknown part says why in one sentence", () => {
    // Not a Report the scorer writes; the renderer must still not end a
    // sentence with a colon and an empty list.
    const s = benchmarkSet(null);
    s.benchmark.score = null;
    s.benchmark.verdict = "incomplete";
    const got = benchmarkSection(s);
    assertIncludesAll(got, [
      "**Score: none**",
      "There is no single score: no area has a part that applies to this project.",
    ]);
    assert.ok(!got.includes("these parts are unknown"), got);
  });

  test("a folder without package.json names the Limitation, not a missing part", () => {
    // Areas exist and every part is measured; the score is none because the
    // Run examined no package (spec 20, review finding).
    const p = scoredProject();
    const s = p.done();
    s.limitations.push(runLimitation(noPackageFound));
    apply(s);
    assert.equal(s.benchmark.score, null);
    const got = benchmarkSection(s);
    assertIncludesAll(got, [
      "**Score: none**",
      "There is no single score: the project has no package.json, so no package was scored (`no_package_found`).",
    ]);
    assert.ok(!got.includes("no area has a part"), got);
    assert.ok(!got.includes("these parts are unknown"), got);
  });

  test("a folder without package.json and an unknown part names both reasons", () => {
    const p = scoredProject();
    p.deselect("lint.correctness");
    const s = p.done();
    s.limitations.push(runLimitation(noPackageFound));
    apply(s);
    const got = benchmarkSection(s);
    assertIncludesAll(got, [
      "the project has no package.json, so no package was scored (`no_package_found`).",
      "these parts are unknown:",
      "- Code correctness, Correctness lint:",
    ]);
  });
});

// Go: TestAGateSetsTheVerdictToFailAndTheMarkdownListsIt.
test("a Gate sets the Verdict to fail and the Markdown lists it", () => {
  const s = benchmarkSet((p) => {
    p.add("syntax.parse", "SyntaxError", true);
  });
  assertIncludesAll(benchmarkSection(s), [
    "Verdict: **fail**",
    "Gates: `F-0001`",
  ]);
});

// Go: TestTheBenchmarkShowsAPartThatIsUnknownBecauseFilesDidNotParse. A Check
// made partial by files ESLint could not parse shows its reason in the
// Benchmark, and the Gaps say how many files were not parsed.
test("the Benchmark shows a part that is unknown because files did not parse", () => {
  const s = benchmarkSet((p) => {
    p.status("tests.smells", StatusPartial, "files_not_parsed");
    p.execution("tests.smells").reason =
      "ESLint could not parse 3 files in this Check's scope, so what they hold was not checked; see the Limitation files_not_parsed";
  });
  assertIncludesAll(benchmarkSection(s), [
    "**Score: none**",
    "no single score",
    "Verdict: **incomplete**",
    "partial: files_not_parsed",
  ]);
  const got = gaps(s);
  assert.ok(got.includes("could not parse 3 files"), got);
});

// Spec 20, finding S11 and S14: the profile's constants are in report.md below
// the parts table, and every area name and the list of required areas in it
// come from the profile's constants in the Report. A profile change cannot
// leave an old name in a sentence.
describe("report.md lists the constants of the profile below the parts table", () => {
  test("every constant is a row, after the parts table and before the Gates line", () => {
    const got = benchmarkSection(benchmarkSet(null));
    const at = (needle: string): number => {
      const i = got.indexOf(needle);
      assert.ok(i >= 0, `no ${needle} in:\n${got}`);
      return i;
    };
    assert.ok(at("### Parts") < at("### Profile constants"));
    assert.ok(at("### Profile constants") < at("Gates: none"));
    assertIncludesAll(got, [
      "| Area weights | Tests 40, Validity 20, Security 25, Code correctness 15 |",
      "| Areas a single score requires | Tests, Validity, Security, Code correctness |",
      "| Severity weights of an advisory (V) | critical 10, high 5, moderate 2, low 0.5 |",
      "| Scope weights of an advisory (V) | prod 1, dev 0.25 |",
      "| An unknown severity or scope counts as | `moderate`, `prod` |",
      "| Manifest scores | broken 0, missing lockfile 50, clean 100 |",
      "| Damping of repeated hits | n_eff = sum over the rules of (1 + log2(hits of the rule)) |",
    ]);
  });

  test("a constant of the Report changes the line, so the line is not typed in the renderer", () => {
    const s = benchmarkSet(null);
    const c = s.benchmark.profile_constants;
    assert.ok(c);
    c.severity_weights.critical = 20;
    c.manifest_scores.missing_lockfile = 40;
    const got = benchmarkSection(s);
    assertIncludesAll(got, [
      "critical 20, high 5",
      "broken 0, missing lockfile 40, clean 100",
    ]);
  });
});

describe("the area names and the required areas of report.md come from the profile", () => {
  test("a renamed area is renamed in every table and sentence", () => {
    const s = benchmarkSet((p) => {
      p.deselect("lint.correctness");
    });
    const area = s.benchmark.profile_constants?.areas.find(
      (a) => a.id === "code_correctness",
    );
    assert.ok(area);
    area.label = "Code health";
    const got = benchmarkSection(s);
    assertIncludesAll(got, [
      "| Code health | 15 |",
      "| Code health | Correctness lint |",
      "- Code health, Correctness lint: `deselected`",
      "Tests, Validity, Security and Code health) fully measured",
    ]);
    assert.ok(!got.includes("Code correctness"), got);
  });

  test("the sentence names the areas the profile requires, and only those", () => {
    const s = benchmarkSet((p) => {
      p.deselect("lint.correctness");
    });
    for (const a of s.benchmark.profile_constants?.areas ?? []) {
      a.required = a.id === "code_correctness" || a.id === "tests";
    }
    const got = benchmarkSection(s);
    assertIncludesAll(got, [
      "it needs every required area that exists (Tests and Code correctness) fully measured",
      "| Areas a single score requires | Tests, Code correctness |",
    ]);
  });

  test("an area without a label in the constants shows its ID, never an empty cell", () => {
    const s = benchmarkSet(null);
    assert.ok(s.benchmark.profile_constants);
    s.benchmark.profile_constants.areas = [];
    const got = benchmarkSection(s);
    assert.ok(!got.includes("|  | 40 |"), got);
    assert.ok(got.includes("| tests | 40 |"), got);
  });

  test("the validator rejects a profile that names an area without a label", () => {
    const s = benchmarkSet(null);
    const area = s.benchmark.profile_constants?.areas[1];
    assert.ok(area);
    area.label = "";
    assert.deepEqual(validateRules(s), [
      "profile constants name the area validity without a label",
    ]);
  });

  test("the renderer holds no area name of its own", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./benchmark.ts", import.meta.url)),
      "utf8",
    );
    for (const name of [
      '"Tests"',
      '"Validity"',
      '"Security"',
      '"Code correctness"',
      "areaNames",
    ]) {
      assert.ok(
        !source.includes(name),
        `render/benchmark.ts holds ${name}: take it from the profile constants`,
      );
    }
  });
});
