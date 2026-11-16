// The Benchmark section of report.md: score or range, Verdict, the area and
// part tables, Gates, side indicators and the fingerprint.

import { formatFloatFixed } from "../gocompat/fmt.ts";
import { formatFloatF } from "../gocompat/strconv.ts";
import { hasLimitation, noPackageFound } from "../resultset/run_limitations.ts";
import {
  type Benchmark,
  type BenchmarkPart,
  BenchmarkNotRequested,
  PartMeasured,
  PartNotApplicable,
  PartProjectFault,
  PartReasonDeselectedByFast,
  PartUnknown,
} from "../resultset/types.ts";
import {
  cell,
  cellCode,
  code,
  joinCode,
  ptrStr,
  text,
  yesNo,
} from "./escape.ts";
import type { Md } from "./markdown.ts";

/** ComparabilityNote closes the Benchmark section of every benchmark report. */
export const ComparabilityNote =
  "> Scores are comparable only between Runs with equal fingerprints. Every constant of this profile is an uncalibrated expert prior.";

/**
 * areaLabel is the name of an area in report.md. It comes from the profile's
 * constants in the Report, so a change of the profile changes every sentence
 * and table of report.md with it; an area the constants do not name (a Report
 * the validator rejects) shows its ID and never an empty cell.
 */
function areaLabel(b: Benchmark, id: string): string {
  return b.profile_constants?.areas.find((a) => a.id === id)?.label ?? id;
}

/** requiredAreaLabels are the labels of the areas a single score requires, in report order. */
function requiredAreaLabels(b: Benchmark): string[] {
  return (b.profile_constants?.areas ?? [])
    .filter((a) => a.required)
    .map((a) => a.label);
}

/** listOf joins words as "A", "A and B" or "A, B and C". */
function listOf(words: readonly string[]): string {
  if (words.length < 2) {
    return words.join("");
  }
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1] ?? ""}`;
}

/** one is Go's %.1f. */
function one(x: number): string {
  return formatFloatFixed(x, 1);
}

/**
 * benchmark writes the Benchmark section: score or range, Verdict, the area
 * and part tables, Gates, side indicators and the fingerprint.
 */
export function benchmark(m: Md): void {
  m.heading(2, "Benchmark");
  const b = m.s.benchmark;
  if (b.status === BenchmarkNotRequested) {
    m.none("No Benchmark score computed in test mode.");
    return;
  }

  const profile = ptrStr(b.profile_id);
  const verdict = ptrStr(b.verdict);
  if (b.score !== null) {
    m.line(
      `**Score: ${one(b.score)} of 100** (uncalibrated, profile ${code(profile)}). Verdict: **${text(verdict)}**.`,
    );
  } else {
    m.line(
      `**Score: none** (uncalibrated, profile ${code(profile)}). Verdict: **${text(verdict)}**.`,
    );
    m.line("");
    const unknown = unknownParts(b);
    // A folder without package.json has areas that exist and parts that are
    // measured: the Limitation, not a missing part, is why there is no score.
    const noPackage = hasLimitation(m.s, noPackageFound);
    if (noPackage) {
      m.line(
        `There is no single score: the project has no package.json, so no package was scored (${code(noPackageFound)}).`,
      );
    }
    if (unknown.length === 0) {
      if (!noPackage) {
        m.line(
          "There is no single score: no area has a part that applies to this project.",
        );
      }
    } else {
      if (noPackage) {
        m.line("");
      }
      m.line(
        `There is no single score: it needs every required area that exists (${text(listOf(requiredAreaLabels(b)))}) fully measured, and these parts are unknown:`,
      );
      m.line("");
      for (const line of unknown) {
        m.line(line);
      }
    }
    if (fastDeselectedAPart(m, b)) {
      m.line("");
      m.line(
        "`--fast` is the reason: it left out Checks whose parts count in the score, so those parts are unknown. A Run without `--fast` measures them.",
      );
    }
  }
  m.line("");
  m.line(
    "The single score is only an overview. The score of each area and of each part below is the detailed result.",
  );
  if (b.range !== null) {
    m.line("");
    m.line(
      `Range: ${one(b.range.low)} to ${one(b.range.high)}, with every unknown part set to 0 and to 100.`,
    );
  }
  m.line("");

  areas(m, b);
  parts(m, b);
  profileConstants(m, b);
  gates(m, b);
  indicators(m, b);
  fingerprint(m, b);
}

// unknownParts lists every unknown part as a bullet with its area and its
// reason code.
function unknownParts(b: Benchmark): string[] {
  const lines: string[] = [];
  for (const a of b.areas) {
    for (const p of a.parts) {
      if (p.state === PartUnknown) {
        lines.push(
          `- ${text(areaLabel(b, a.id))}, ${text(p.label)}: ${code(ptrStr(p.reason))}`,
        );
      }
    }
  }
  return lines;
}

// fastDeselectedAPart says whether a part is unknown because --fast left its
// Check out.
function fastDeselectedAPart(m: Md, b: Benchmark): boolean {
  if (!m.s.selection.fast) {
    return false;
  }
  return b.areas.some((a) =>
    a.parts.some(
      (p) =>
        p.state === PartUnknown &&
        ptrStr(p.reason).startsWith(PartReasonDeselectedByFast),
    ),
  );
}

function areas(m: Md, b: Benchmark): void {
  m.heading(3, "Areas");
  m.line("| Area | Weight | Score | Contribution | Fully measured |");
  m.line("|---|---|---|---|---|");
  for (const a of b.areas) {
    let score = "unknown";
    let contribution = "none";
    if (!a.exists) {
      score = "dropped";
    } else if (a.score !== null) {
      score = one(a.score);
    } else if (a.range !== null) {
      score = `unknown (${one(a.range.low)} to ${one(a.range.high)})`;
    }
    if (a.contribution !== null) {
      contribution = one(a.contribution);
    }
    m.line(
      `| ${cell(areaLabel(b, a.id))} | ${String(a.weight)} | ${score} | ${contribution} | ${yesNo(a.fully_measured)} |`,
    );
  }
  m.line("");
}

function parts(m: Md, b: Benchmark): void {
  m.heading(3, "Parts");
  m.line("The area score is the lowest score of its parts.");
  m.line("");
  m.line(
    "| Area | Part | Raw value | Unit | n_eff | x50 | Score | State | Source Checks |",
  );
  m.line("|---|---|---|---|---|---|---|---|---|");
  for (const a of b.areas) {
    for (const p of a.parts) {
      m.line(
        `| ${cell(areaLabel(b, a.id))} | ${cell(p.label)} | ${num(p.raw_value)} | ${cell(p.raw_unit)} | ${num(p.n_eff)} | ${num(p.x50)} | ` +
          `${p.score === null ? "" : one(p.score)} | ${cell(partState(p))} | ${p.source_checks.map(cellCode).join(", ")} |`,
      );
    }
  }
  m.line("");
}

/**
 * profileConstants lists every constant of the profile that the part table
 * does not show (the x50 of a part is in its row), so the score of every part
 * can be recomputed by hand from this report.md alone.
 */
function profileConstants(m: Md, b: Benchmark): void {
  const c = b.profile_constants;
  if (c === null) {
    return;
  }
  const words = (pairs: readonly (readonly [string, number])[]): string =>
    pairs.map(([k, v]) => `${k} ${formatFloatF(v)}`).join(", ");
  m.heading(3, "Profile constants");
  m.line(
    "Every number the score is computed from, besides the x50 of each part in the table above. They are uncalibrated expert priors.",
  );
  m.line("");
  m.line("| Constant | Value |");
  m.line("|---|---|");
  m.line(
    `| Area weights | ${cell(words(c.areas.map((a) => [a.label, a.weight])))} |`,
  );
  m.line(
    `| Areas a single score requires | ${cell(requiredAreaLabels(b).join(", "))} |`,
  );
  m.line(
    `| Severity weights of an advisory (V) | ${cell(words(Object.entries(c.severity_weights)))} |`,
  );
  m.line(
    `| Scope weights of an advisory (V) | ${cell(words(Object.entries(c.scope_weights)))} |`,
  );
  m.line(
    `| An unknown severity or scope counts as | ${cellCode(c.unknown_severity_counts_as)}, ${cellCode(c.unknown_scope_counts_as)} |`,
  );
  m.line(
    `| Manifest scores | ${cell(words(Object.entries(c.manifest_scores).map(([k, v]) => [k.replaceAll("_", " "), v])))} |`,
  );
  m.line(`| Damping of repeated hits | ${cell(c.damping_rule)} |`);
  m.line(`| Score of a count-based part | ${cell(c.part_score_rule)} |`);
  m.line("");
}

const stateNames: Readonly<Record<string, string>> = {
  [PartMeasured]: "measured",
  [PartNotApplicable]: "not applicable, dropped",
  [PartProjectFault]: "the project's fault, scores 0",
  [PartUnknown]: "unknown",
};

function partState(p: BenchmarkPart): string {
  let state = stateNames[p.state] ?? "";
  if (state === "") {
    state = p.state;
  }
  if (p.reason !== null && p.reason !== "") {
    state += " (" + p.reason + ")";
  }
  return state;
}

function gates(m: Md, b: Benchmark): void {
  if (b.gate_finding_ids.length === 0) {
    m.line("Gates: none");
    m.line("");
    return;
  }
  m.line(
    `Gates: ${joinCode(b.gate_finding_ids)}. A Gate makes the Verdict fail and never changes the score or the range.`,
  );
  m.line("");
}

function indicators(m: Md, b: Benchmark): void {
  m.heading(3, "Side indicators (weight 0)");
  m.line("These are shown next to the score and never change it.");
  m.line("");
  m.line("| Indicator | Value | Unit | State |");
  m.line("|---|---|---|---|");
  for (const s of b.side_indicators) {
    let state = s.state;
    if (s.reason !== null && s.reason !== "") {
      state += " (" + s.reason + ")";
    }
    m.line(
      `| ${cell(s.label)} | ${num(s.value)} | ${cell(s.unit)} | ${cell(state)} |`,
    );
  }
  m.line("");
}

function recorded(label: string, v: string | null): string {
  return v === null ? `- ${label}: not recorded` : `- ${label}: ${code(v)}`;
}

function fingerprint(m: Md, b: Benchmark): void {
  m.heading(3, "Benchmark fingerprint");
  if (b.fingerprint === null) {
    m.empty();
    return;
  }
  const f = b.fingerprint.fields;
  m.line(`Fingerprint: ${code(b.fingerprint.hash)}`);
  m.line("");
  m.line(`- Profile: ${code(f.profile_id)}`);
  m.line(`- Execution profile: ${code(f.execution_profile_id)}`);
  m.line(`- Catalog version: ${code(f.catalog_version)}`);
  m.line(`- Toolset version: ${code(f.toolset_version)}`);
  m.line(`- Deselected Checks: ${orNone(joinCode(f.deselected_checks))}`);
  m.line(`- Image digests: ${orNone(joinCode(f.image_digests))}`);
  m.line(`- ESLint config hashes: ${orNone(joinCode(f.eslint_config_hashes))}`);
  m.line(`- Security rule hashes: ${orNone(joinCode(f.security_rule_hashes))}`);
  m.line(recorded("Advisory database date", f.advisory_database_date));
  m.line(recorded("TypeScript 6 version", f.typescript6_version));
  m.line(recorded("GitLab CI schema hash", f.gitlab_ci_schema_hash));
  m.line(recorded("Kubernetes schema version", f.kubernetes_schema_version));
  m.line(recorded("Typed lint rule list hash", f.typed_lint_rules_hash));
  const runtimes = f.runtimes.map((r) =>
    code("Node " + r.node_version + ", npm " + r.npm_version),
  );
  m.line(`- Runtimes: ${orNone(runtimes.join("; "))}`);
  m.line("");
  m.line(ComparabilityNote);
  m.line("");
}

function orNone(s: string): string {
  return s === "" ? "none" : s;
}

/** num shows a value without trailing zeros, or an empty cell for null. */
function num(v: number | null): string {
  return v === null ? "" : formatFloatF(v);
}
