import {
  metricTypeCoverageIdentifiers,
  metricTypeCoveragePercent,
  ruleGitlabSchema,
  ruleGitlabYAML,
  ruleHelmTemplate,
  ruleKubernetesInvalid,
  ruleLockfileMissing,
  ruleRunnerNotInstalled,
  ruleTestFileLoadFailed,
} from "../checks/names.ts";
import { compareBytes } from "../gocompat/strings.ts";
import {
  type Finding,
  type Metric,
  type Set,
  FieldUnknown,
  SeverityError,
} from "../resultset/types.ts";
import { nEff } from "./formula.ts";
import {
  manifestScores,
  scopeWeightOf,
  scoreMax,
  scoreMin,
  severityWeightOf,
  unknownScopeCountsAs,
  unknownSeverityCountsAs,
} from "./profile_constants.ts";

/**
 * PartInput is what a part's measure sees: the Findings of the completed
 * executions of the part's Checks, and the Contexts those ran in. Executions
 * that did not complete never get this far; the part is unknown or the
 * project's fault before its measure runs.
 */
export interface PartInput {
  readonly set: Set;
  readonly findings: readonly Finding[];
  readonly contexts: ReadonlySet<string>;
  /**
   * metrics are the Metrics of the same executions, for parts that score a
   * measurement instead of counting Findings.
   */
  readonly metrics: readonly Metric[];
}

/** Measurement is what a part's measure reports. */
export interface Measurement {
  /** raw is the number the formula starts from. */
  raw: number;
  /**
   * nEff is the damped count, for parts that damp repeated hits. A
   * count-based part uses it in place of raw.
   */
  nEff: number | null;
  /** score is given by parts that are not count-based, such as the manifest. */
  score: number | null;
  /** fault is a reason code. The project is at fault and the part scores 0. */
  fault: string;
}

export type Measure = (input: PartInput) => Measurement;

/** measurement fills the fields a measure leaves out with Go's zero values. */
export function measurement(m: Partial<Measurement>): Measurement {
  return { raw: 0, nEff: null, score: null, fault: "", ...m };
}

// The rule IDs, Evidence kinds and Metric names the scorer selects on are
// exported constants of the Checks that emit them, imported above. The scorer
// holds no literal of them; scorer_names.test.ts keeps it so.

export function ruleOf(f: Finding): string {
  return f.rule_id ?? "";
}

/**
 * isError says a Finding has the severity error. The parts that count what
 * their Checks report as errors select by this and not by `gate`, so that a
 * change of which Findings are Gates never changes a part's raw value.
 */
export function isError(f: Finding): boolean {
  return f.severity === SeverityError;
}

/** primaryPath is the project path a Finding points at, or "" without one. */
function primaryPath(f: Finding): string {
  return f.locations[0]?.path ?? "";
}

type Keep = ((f: Finding) => boolean) | null;

// --- generic measures ---

/**
 * measureDampedHits counts the Findings that pass keep (all when null), damps
 * repeated hits of one rule, and scores n_eff.
 */
export function measureDampedHits(keep: Keep): Measure {
  return (input) => {
    const perRule = new Map<string, number>();
    let hits = 0;
    for (const f of input.findings) {
      if (keep !== null && !keep(f)) {
        continue;
      }
      const rule = ruleOf(f);
      perRule.set(rule, (perRule.get(rule) ?? 0) + 1);
      hits++;
    }
    return measurement({ raw: hits, nEff: nEff(perRule) });
  };
}

/**
 * measureFiles counts the distinct files that the Findings passing keep point
 * at. A Finding without a path counts as a file of its own.
 */
export function measureFiles(keep: Keep): Measure {
  return (input) => {
    const files = new globalThis.Set<string>();
    for (const f of input.findings) {
      if (keep !== null && !keep(f)) {
        continue;
      }
      let p = primaryPath(f);
      if (p === "") {
        p = "finding:" + f.id;
      }
      files.add(p);
    }
    return measurement({ raw: files.size });
  };
}

// --- Tests ---

/**
 * measurePassRate is the mean over the (suite, test file) pairs of
 * passed/found, so a file two suites load counts once per suite. A focused
 * test that passed counts as not passed. A file that failed to load counts as
 * one pair with rate 0, and a suite that failed to load as one pair too. A
 * missing runner, or no test at all, is the project's fault.
 *
 * Go summed the rates over a map in random order; the sum here runs in the
 * order the pairs are first seen, which is report order.
 */
export function measurePassRate(input: PartInput): Measurement {
  const files = new Map<string, { found: number; passed: number }>();
  const key = (ctx: string, suite: string, file: string) =>
    JSON.stringify([ctx, suite, file]);

  for (const f of input.findings) {
    if (ruleOf(f) === ruleRunnerNotInstalled) {
      return measurement({ fault: "test_runner_not_installed" });
    }
  }
  for (const tf of input.set.inventory.test_files) {
    if (input.contexts.has(tf.context_id) && tf.found > 0) {
      files.set(key(tf.context_id, tf.suite, tf.file), {
        found: tf.found,
        passed: Math.max(tf.passed - tf.passed_focused, 0),
      });
    }
  }
  for (const f of input.findings) {
    if (ruleOf(f) !== ruleTestFileLoadFailed) {
      continue;
    }
    const k = key(f.context_id, f.suite ?? "", primaryPath(f));
    if (!files.has(k)) {
      files.set(k, { found: 1, passed: 0 });
    }
  }
  if (files.size === 0) {
    return measurement({ fault: "no_tests" });
  }
  let sum = 0;
  for (const c of files.values()) {
    sum += c.passed / c.found;
  }
  const pct = (scoreMax * sum) / files.size;
  return measurement({ raw: pct, score: pct });
}

// --- Validity ---

/**
 * measureManifest scores the worst package: broken or inconsistent is 0, a
 * missing lockfile is 50, otherwise 100. A Finding of severity error is a
 * broken or inconsistent package; the part does not read `gate`.
 */
export function measureManifest(input: PartInput): Measurement {
  let broken = 0;
  let missing = 0;
  for (const f of input.findings) {
    if (isError(f)) {
      broken++;
    } else if (ruleOf(f) === ruleLockfileMissing) {
      missing++;
    }
  }
  if (broken > 0) {
    return measurement({ raw: broken, score: manifestScores.broken });
  }
  if (missing > 0) {
    return measurement({ raw: missing, score: manifestScores.missingLockfile });
  }
  return measurement({ score: manifestScores.clean });
}

/**
 * measureInstall scores 0 when an install failed because of the project: the
 * errors of package.install. The part does not read `gate`.
 */
export function measureInstall(input: PartInput): Measurement {
  const failures = input.findings.filter(isError).length;
  if (failures > 0) {
    return measurement({ raw: failures, score: scoreMin });
  }
  return measurement({ score: scoreMax });
}

const chartIn = "chart in ";
const doesNotRender = " does not render with its ";

/**
 * helmChartInMessage is the first match of Go's
 * `chart in (.+?) does not render with its ` (RE2: `.` is any character but
 * a newline), as a scanner in linear time instead of a backtracking regular
 * expression over project text.
 */
export function helmChartInMessage(message: string): string | null {
  let from = 0;
  for (;;) {
    const i = message.indexOf(chartIn, from);
    if (i < 0) {
      return null;
    }
    const start = i + chartIn.length;
    const nl = message.indexOf("\n", start);
    const lineEnd = nl < 0 ? message.length : nl;
    // The capture holds at least one character and no newline.
    if (start < lineEnd) {
      const j = message.indexOf(doesNotRender, start + 1);
      if (j >= 0 && j < lineEnd) {
        return message.slice(start, j);
      }
    }
    // A later start on the same line finds no ending before the newline
    // either, so the next try starts on the next line.
    if (nl < 0) {
      return null;
    }
    from = nl + 1;
  }
}

/**
 * measureHelm counts the charts that fail to render, with any values file:
 * the errors of rule helm.template. The chart is named in the Finding's
 * message; without that, its folder is taken from the Finding's path. Errors
 * of `helm lint` never count.
 */
export function measureHelm(input: PartInput): Measurement {
  const charts = new globalThis.Set<string>();
  for (const f of input.findings) {
    if (!isError(f) || ruleOf(f) !== ruleHelmTemplate) {
      continue;
    }
    let chart = helmChartInMessage(f.message) ?? "";
    if (chart === "") {
      chart = dir(primaryPath(f));
    }
    charts.add(chart);
  }
  return measurement({ raw: charts.size });
}

/**
 * measureGitlabCI counts the invalid files and the other problems that make
 * GitLab reject the pipeline: a missing local include, and a reference to a
 * job or stage that does not exist: the errors of the Check. A file with
 * several schema errors counts once. Notes, such as references while an
 * include is unresolved, never count.
 */
export function measureGitlabCI(input: PartInput): Measurement {
  const problems = new globalThis.Set<string>();
  for (const f of input.findings) {
    if (!isError(f)) {
      continue;
    }
    switch (ruleOf(f)) {
      case ruleGitlabSchema:
      case ruleGitlabYAML:
        problems.add("file:" + primaryPath(f));
        break;
      default:
        problems.add("finding:" + f.fingerprint.value);
    }
  }
  return measurement({ raw: problems.size });
}

/**
 * measureKubernetes counts the invalid resources: the Findings of rule
 * kubernetes.invalid. The Check merges one resource that several values files
 * render into one Finding, so these are the resources. A resource that
 * kubeconform could not validate is a Finding of rule kubernetes.error and
 * never counts.
 */
export const measureKubernetes: Measure = (input) =>
  measurement({
    raw: input.findings.filter((f) => ruleOf(f) === ruleKubernetesInvalid)
      .length,
  });

/**
 * measureCompose counts the compose sets that `docker compose config`
 * rejects: the errors of the Check, at most one per set, because compose
 * stops at its first error. Warnings never count.
 */
export const measureCompose: Measure = (input) =>
  measurement({ raw: input.findings.filter(isError).length });

/** dir is the part of a path before its last slash, or "." without one. */
export function dir(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "." : p.slice(0, i);
}

// --- Security ---

/**
 * measureSecrets scores 0 for any secret outside Test data and Test code. A
 * secret in Test code is still reported, but tests that use made-up tokens
 * are normal, so it does not decide the Security area.
 */
export function measureSecrets(input: PartInput): Measurement {
  const n = input.findings.filter(
    (f) => !f.in_test_data && !f.in_test_code,
  ).length;
  if (n > 0) {
    return measurement({ raw: n, score: scoreMin });
  }
  return measurement({ score: scoreMax });
}

/**
 * measureVulnerabilities is the measure of V, the sum over the merged
 * advisories of severity weight times scope weight. It reads the closed
 * fields advisory_severity and dependency_scope of each Finding, never the
 * Evidence text, which redaction may have rewritten. The weights, and what the
 * value "unknown" counts as, are constants of the profile
 * (profile_constants.ts). A null field, which only a hand-built set has, is
 * unknown.
 */
export const measureVulnerabilities: Measure = (input) => {
  let v = 0;
  for (const f of input.findings) {
    v +=
      weightOf(severityWeightOf, f.advisory_severity, unknownSeverityCountsAs) *
      weightOf(scopeWeightOf, f.dependency_scope, unknownScopeCountsAs);
  }
  return measurement({ raw: v });
};

/**
 * weightOf is the weight of the field's word. A null field, the value
 * "unknown" and a word the table does not hold (which the schema rejects in a
 * Report) all weigh what unknownAs weighs.
 */
export function weightOf(
  weight: (word: string) => number | undefined,
  field: string | null,
  unknownAs: string,
): number {
  const fallback = weight(unknownAs);
  if (fallback === undefined) {
    // The profile's constants name a word of the table; a build that does not
    // is wrong, and a NaN would move every score silently.
    throw new Error(
      `internal error: the profile counts an unknown word as ${unknownAs}, which has no weight`,
    );
  }
  return weight(field ?? FieldUnknown) ?? fallback;
}

// --- Code correctness ---

/**
 * measureSuppressions counts the Suppression comments in Source code and
 * Test code, which is all the Check records.
 */
export function measureSuppressions(input: PartInput): Measurement {
  let n = 0;
  for (const s of input.set.inventory.suppressions) {
    if (s.file_class === "source" || s.file_class === "test_code") {
      n += s.count;
    }
  }
  return measurement({ raw: n });
}

/**
 * measureTypeCoverage is the type coverage percentage over Source code, as
 * it is: the score is the percentage. With several packages it is the mean
 * of their percentages weighted by their identifier counts, which is the
 * share of typed identifiers over all of them; without counts it is the
 * plain mean. A package without identifiers is fully covered.
 *
 * Go summed over a map in random order; the sum here runs in byte order of
 * the Context IDs.
 */
export function measureTypeCoverage(input: PartInput): Measurement {
  const byContext = new Map<
    string,
    { percent: number | null; identifiers: number | null }
  >();
  for (const m of input.metrics) {
    if (m.value === null) {
      continue;
    }
    let p = byContext.get(m.context_id);
    if (p === undefined) {
      p = { percent: null, identifiers: null };
      byContext.set(m.context_id, p);
    }
    if (m.name === metricTypeCoveragePercent) {
      p.percent = m.value;
    } else if (m.name === metricTypeCoverageIdentifiers) {
      p.identifiers = m.value;
    }
  }
  let sum = 0;
  let weight = 0;
  let plainSum = 0;
  let n = 0;
  for (const ctx of [...byContext.keys()].sort(compareBytes)) {
    const p = byContext.get(ctx);
    if (p === undefined || p.percent === null) {
      continue;
    }
    plainSum += p.percent;
    n++;
    if (p.identifiers !== null) {
      sum += p.percent * p.identifiers;
      weight += p.identifiers;
    }
  }
  let pct = scoreMax;
  if (weight > 0) {
    pct = sum / weight;
  } else if (n > 0) {
    pct = plainSum / n;
  }
  return measurement({ raw: pct, score: pct });
}
