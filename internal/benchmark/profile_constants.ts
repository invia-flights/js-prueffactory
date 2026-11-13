// The numbers and the vocabulary of the Benchmark profile that the measures
// read. They live here, in a module that imports no measure, because
// profile.ts imports the measures and a measure that read them from profile.ts
// would import it back. profile.ts re-exports every name of this module: the
// "profile module" of the README is the two together, and
// scorer_numbers.test.ts fails when a scorer module holds a number of its own.
//
// Every constant of the profile is an expert prior. The Report shows all of
// them in benchmark.profile_constants, so that a reader can recompute every
// part by hand.

import {
  AdvisorySeverityCritical,
  AdvisorySeverityHigh,
  AdvisorySeverityLow,
  AdvisorySeverityModerate,
  DependencyScopeDev,
  DependencyScopeProd,
} from "../resultset/types.ts";

/**
 * ProfileID is the Benchmark profile of milestone 2. Its v0 parts and
 * constants are those of milestone 1; the new parts are added by the Check
 * tickets. The ID moved from v1 to v2 with the Gate rules of execution-v2
 * (the Gates of a Run are part of the profile) and the stricter reading of
 * what api.lint calls an error, so that scores of both are never compared.
 */
export const ProfileID = "benchmark-v2-uncalibrated";

// Area IDs.
export const areaTests = "tests";
export const areaValidity = "validity";
export const areaSecurity = "security";
export const areaCode = "code_correctness";

/** areaOrder is the order areas are reported in. */
export const areaOrder: readonly string[] = [
  areaTests,
  areaValidity,
  areaSecurity,
  areaCode,
];

/**
 * areaLabels are the names of the areas in report.md. Every area of the
 * profile has one (profile.test.ts); the renderer reads the label from the
 * Report, which carries it in profile_constants.
 */
export const areaLabels: Readonly<Record<string, string>> = {
  [areaTests]: "Tests",
  [areaValidity]: "Validity",
  [areaSecurity]: "Security",
  [areaCode]: "Code correctness",
};

/** areaWeights are the weights of the areas in the single score. */
export const areaWeights: Readonly<Record<string, number>> = {
  [areaTests]: 40,
  [areaValidity]: 20,
  [areaSecurity]: 25,
  [areaCode]: 15,
};

/**
 * requiredAreas are the core areas: every one of them that exists must be
 * fully measured for a single score.
 */
export const requiredAreas: readonly string[] = areaOrder;

/** scoreMin and scoreMax are the ends of the scale of a part, an area and the score. */
export const scoreMin = 0;
export const scoreMax = 100;

/** SeverityWeights are the weights of the advisory severities in V. */
export interface SeverityWeights {
  readonly critical: number;
  readonly high: number;
  readonly moderate: number;
  readonly low: number;
}

/** ScopeWeights are the weights of the dependency scopes in V. */
export interface ScopeWeights {
  readonly prod: number;
  readonly dev: number;
}

/** severityWeights are the weights of the advisory severities in the Vulnerabilities value V. */
export const severityWeights: SeverityWeights = {
  critical: 10,
  high: 5,
  moderate: 2,
  low: 0.5,
};

/** scopeWeights are the weights of the dependency scopes in V. */
export const scopeWeights: ScopeWeights = { prod: 1, dev: 0.25 };

/**
 * unknownSeverityCountsAs is the advisory severity that the Vulnerabilities
 * part counts for the field value "unknown". An advisory whose severity the
 * data does not state or the Check does not know is neither dropped nor
 * counted as harmless: it weighs as a moderate one.
 */
export const unknownSeverityCountsAs = AdvisorySeverityModerate;

/**
 * unknownScopeCountsAs is the dependency scope that the Vulnerabilities part
 * counts for the field value "unknown": production, the careful side.
 */
export const unknownScopeCountsAs = DependencyScopeProd;

/** severityWeightOf is the weight of an advisory severity word, or undefined for another word. */
export function severityWeightOf(word: string): number | undefined {
  switch (word) {
    case AdvisorySeverityCritical:
      return severityWeights.critical;
    case AdvisorySeverityHigh:
      return severityWeights.high;
    case AdvisorySeverityModerate:
      return severityWeights.moderate;
    case AdvisorySeverityLow:
      return severityWeights.low;
    default:
      return undefined;
  }
}

/** scopeWeightOf is the weight of a dependency scope word, or undefined for another word. */
export function scopeWeightOf(word: string): number | undefined {
  switch (word) {
    case DependencyScopeProd:
      return scopeWeights.prod;
    case DependencyScopeDev:
      return scopeWeights.dev;
    default:
      return undefined;
  }
}

/**
 * manifestScores are the scores of the Manifest part: the worst package
 * decides. Broken or inconsistent scores the minimum, a missing lockfile half,
 * anything else the maximum.
 */
export const manifestScores = {
  broken: scoreMin,
  missingLockfile: 50,
  clean: scoreMax,
} as const;

/**
 * dampingRule and partScoreRule say in words what formula.ts computes. They
 * are in the Report next to the numbers, so a reader can repeat the formula.
 */
export const dampingRule =
  "n_eff = sum over the rules of (1 + log2(hits of the rule))";
export const partScoreRule = "score = 100 * 2^(-x / x50)";
