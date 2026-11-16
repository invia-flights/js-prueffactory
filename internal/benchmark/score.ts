import {
  compareExecutions,
  compareFindings,
  compareMetrics,
} from "../resultset/finalize.ts";
import { normalize } from "../resultset/normalize.ts";
import { hasLimitation, noPackageFound } from "../resultset/run_limitations.ts";
import {
  type Benchmark,
  type BenchmarkArea,
  BenchmarkComputed,
  BenchmarkIncomplete,
  type BenchmarkPart,
  type Execution,
  PartMeasured,
  PartNotApplicable,
  PartProjectFault,
  PartUnknown,
  type Range,
  type Set,
  VerdictFail,
  VerdictIncomplete,
  VerdictPass,
} from "../resultset/types.ts";
import { fingerprint } from "./fingerprint.ts";
import { partScore, round1, round2 } from "./formula.ts";
import {
  classify,
  classFault,
  classMeasured,
  execsOf,
  findingsOf,
  type Index,
  indexSet,
  isApplicable,
  reasonPrerequisiteFailedProject,
  unknownReason,
} from "./index.ts";
import { metricsOf, sideIndicators } from "./indicators.ts";
import type { Measurement } from "./parts.ts";
import {
  areaOrder,
  type PartDef,
  parts,
  type Profile,
  ProfileID,
  benchmarkV2Profile,
  profileConstants,
  scoreMax,
  scoreMin,
} from "./profile.ts";

/**
 * Measured is what the Checks measured, read from a result set: how every
 * part ended. It holds numbers, state words and the tool's own fixed
 * vocabulary (labels, units, reason codes), and no text of the project or of
 * a tool. The side indicators are not in it: they quote Metric names, units
 * and reasons, so compute builds them from the finished, redacted set, and
 * they never change the score.
 */
export interface Measured {
  readonly areas: readonly AreaResult[];
}

/**
 * measure reads the parts of the Benchmark from a result set. The engine
 * calls it on the assembled set before redaction runs, so that no value
 * registered as a secret can change a part. The set need not be finalized:
 * measure reads it in report order and changes nothing in it.
 */
export function measure(s: Set): Measured {
  return measureWith(s, benchmarkV2Profile);
}

/**
 * compute scores a finished result set. The set must be finalized, so that
 * Finding IDs and Gate counts are final. compute reads the set and changes
 * nothing; apply puts the result into it. The parts come from `measured`
 * when the caller measured the set earlier (before redaction), and from the
 * set itself when it did not.
 */
export function compute(s: Set, measured: Measured = measure(s)): Benchmark {
  return computeWith(s, benchmarkV2Profile, measured);
}

/**
 * apply computes the benchmark section and stores it in the set, together
 * with the profile ID in the set's profiles.
 */
export function apply(s: Set, measured: Measured = measure(s)): void {
  s.benchmark = compute(s, measured);
  s.profiles.benchmark_profile = ProfileID;
  normalize(s);
}

/**
 * inReportOrder is a view of the set whose executions, Findings and Metrics
 * are in the order finalize gives them, so that a part reads the same
 * sequence before and after finalize.
 */
function inReportOrder(s: Set): Set {
  return {
    ...s,
    checks: [...s.checks].sort(compareExecutions),
    findings: [...s.findings].sort(compareFindings),
    metrics: [...s.metrics].sort(compareMetrics),
  };
}

/** PartResult is how one part ended. */
interface PartResult {
  readonly def: PartDef;
  state: string;
  reason: string;
  m: Measurement | null;
  /** score is the part's score, valid unless the part is unknown or dropped. */
  score: number;
}

/** AreaResult is how one area ended. */
interface AreaResult {
  readonly id: string;
  readonly weight: number;
  readonly parts: PartResult[];
  exists: boolean;
  /** full says no part is unknown. */
  full: boolean;
  /** low and high are the area's score with every unknown part at 0 and 100. */
  low: number;
  high: number;
}

/** measureWith is measure with another profile, for tests at its boundaries. */
export function measureWith(s: Set, p: Profile): Measured {
  const idx = indexSet(inReportOrder(s));
  return {
    areas: areaOrder.map((id) => scoreArea(idx, id, p.weights[id] ?? 0)),
  };
}

/** computeWith is compute with another profile, for tests at its boundaries. */
export function computeWith(
  s: Set,
  p: Profile,
  measured: Measured = measureWith(s, p),
): Benchmark {
  const areas = measured.areas;

  let existing = 0;
  let fullWeight = 0;
  for (const a of areas) {
    if (a.exists) {
      existing += a.weight;
      if (a.full) {
        fullWeight += a.weight;
      }
    }
  }
  // A single score needs every core area that exists fully measured: no area
  // drops out of the mean, so measuring less can never raise the score.
  let single = fullWeight > 0;
  for (const a of areas) {
    if (a.exists && !a.full && p.required.includes(a.id)) {
      single = false;
    }
  }
  // A folder without package.json has no package to score: the two areas
  // that the three Checks of a folder measure would stand for the whole.
  if (hasLimitation(s, noPackageFound)) {
    single = false;
  }

  let scoreVal: number | null = null;
  let contributions: Map<string, number> | null = null;
  if (single) {
    let sum = 0;
    contributions = new Map();
    for (const a of areas) {
      if (a.exists && a.full) {
        const c = (a.weight * a.low) / fullWeight;
        contributions.set(a.id, c);
        sum += c;
      }
    }
    scoreVal = sum;
  }

  let rng: Range;
  if (existing > 0) {
    let low = 0;
    let high = 0;
    for (const a of areas) {
      if (a.exists) {
        low += (a.weight * a.low) / existing;
        high += (a.weight * a.high) / existing;
      }
    }
    rng = { low: round1(low), high: round1(high) };
  } else {
    rng = { low: scoreMin, high: scoreMax };
  }

  const gateFindingIDs = s.findings.filter((f) => f.gate).map((f) => f.id);
  const score = scoreVal === null ? null : round1(scoreVal);
  let verdict = VerdictPass;
  if (gateFindingIDs.length > 0) {
    verdict = VerdictFail;
  } else if (score === null) {
    verdict = VerdictIncomplete;
  }

  return {
    status: score === null ? BenchmarkIncomplete : BenchmarkComputed,
    profile_id: p.id,
    score,
    range: rng,
    verdict,
    areas: areas.map((a) => reportArea(a, contributions)),
    gate_finding_ids: gateFindingIDs,
    // From the finished set: its texts are redacted and repaired already.
    side_indicators: sideIndicators(indexSet(inReportOrder(s))),
    fingerprint: fingerprint(s, p.id),
    profile_constants: profileConstants(p),
  };
}

/** scoreArea scores the parts of one area. The area is the minimum of its parts. */
function scoreArea(idx: Index, id: string, weight: number): AreaResult {
  const a: AreaResult = {
    id,
    weight,
    parts: [],
    exists: false,
    full: true,
    low: scoreMax,
    high: scoreMax,
  };
  for (const d of parts) {
    if (d.area !== id) {
      continue;
    }
    const pr = scorePart(idx, d);
    a.parts.push(pr);
    if (pr.state === PartNotApplicable) {
      continue;
    }
    if (pr.state === PartUnknown) {
      a.full = false;
      a.low = Math.min(a.low, scoreMin);
    } else {
      a.low = Math.min(a.low, pr.score);
      a.high = Math.min(a.high, pr.score);
    }
    a.exists = true;
  }
  if (!a.exists) {
    a.full = false;
  }
  return a;
}

/** scorePart finds out how a part ended and scores it. */
function scorePart(idx: Index, d: PartDef): PartResult {
  const pr: PartResult = {
    def: d,
    state: "",
    reason: "",
    m: null,
    score: scoreMin,
  };
  const measuredExecs: Execution[] = [];
  const unknown: Execution[] = [];
  let faultCount = 0;
  let applicable = 0;
  for (const check of d.checks) {
    for (const e of execsOf(idx, check)) {
      if (!isApplicable(e)) {
        continue;
      }
      applicable++;
      const c = classify(e);
      if (c === classMeasured) {
        measuredExecs.push(e);
      } else if (c === classFault) {
        faultCount++;
      } else {
        unknown.push(e);
      }
    }
  }
  if (applicable === 0 && d.noneIsFault !== "") {
    pr.state = PartProjectFault;
    pr.reason = d.noneIsFault;
    return pr;
  }
  if (applicable === 0) {
    pr.state = PartNotApplicable;
    return pr;
  }
  if (faultCount > 0) {
    pr.state = PartProjectFault;
    pr.reason = reasonPrerequisiteFailedProject;
    return pr;
  }
  if (unknown.length > 0) {
    pr.state = PartUnknown;
    pr.reason = unknownReason(unknown);
    return pr;
  }

  const m = d.measure({
    set: idx.set,
    findings: measuredExecs.flatMap((e) => findingsOf(idx, e.id)),
    contexts: new globalThis.Set(measuredExecs.map((e) => e.context_id)),
    metrics: metricsOf(idx, measuredExecs),
  });
  pr.m = m;
  if (m.fault !== "") {
    pr.state = PartProjectFault;
    pr.reason = m.fault;
    return pr;
  }
  pr.state = PartMeasured;
  if (m.score !== null) {
    pr.score = m.score;
  } else if (m.nEff !== null) {
    pr.score = partScore(m.nEff, d.x50);
  } else {
    pr.score = partScore(m.raw, d.x50);
  }
  return pr;
}

/** reportArea turns an area result into its section of the Report. */
function reportArea(
  a: AreaResult,
  contributions: ReadonlyMap<string, number> | null,
): BenchmarkArea {
  const out: BenchmarkArea = {
    id: a.id,
    weight: a.weight,
    exists: a.exists,
    score: null,
    range: null,
    fully_measured: a.full,
    contribution: null,
    parts: a.parts.map(reportPart),
  };
  if (a.exists) {
    out.range = { low: round1(a.low), high: round1(a.high) };
    if (a.full) {
      out.score = round1(a.low);
    }
    const c = contributions?.get(a.id);
    if (c !== undefined) {
      out.contribution = round1(c);
    }
  }
  return out;
}

function reportPart(pr: PartResult): BenchmarkPart {
  const d = pr.def;
  const out: BenchmarkPart = {
    id: d.id,
    label: d.label,
    raw_value: null,
    raw_unit: d.unit,
    n_eff: null,
    x50: d.x50 > 0 ? d.x50 : null,
    score: null,
    state: pr.state,
    reason: pr.reason === "" ? null : pr.reason,
    source_checks: [...d.checks],
  };
  if (pr.state === PartMeasured && pr.m !== null) {
    out.raw_value = round2(pr.m.raw);
    if (pr.m.nEff !== null) {
      out.n_eff = round2(pr.m.nEff);
    }
  }
  if (pr.state === PartMeasured || pr.state === PartProjectFault) {
    out.score = round1(pr.score);
  }
  return out;
}
