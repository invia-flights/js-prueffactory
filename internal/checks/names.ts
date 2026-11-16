// The names that the scorer of the Benchmark selects on: the rule IDs of
// Findings, the kinds of Evidence and the names of Metrics. Each is defined
// here and nowhere else. The Check that emits a name and the scorer that
// selects on it both import it from this module, so that renaming one cannot
// leave the other selecting nothing, and the scorer needs no Check module,
// which load the whole Catalog and its helper files, to know a string.
//
// This module imports nothing and has no side effect: keep it so.
// internal/benchmark/scorer_names.test.ts pins both.

// ---- Check IDs ----

/** testsExistingID is the ID of the Check that runs the project's own test suites (tests.existing). Every Check that reads or writes its results, and the Benchmark, name it through this constant. */
export const testsExistingID = "tests.existing";

// ---- rules ----

/** ruleRunnerNotInstalled is the rule of the Finding for a suite whose runner is not installed (tests.existing). The Benchmark reads it as the project's fault. */
export const ruleRunnerNotInstalled = "test-runner-not-installed";

/** ruleTestFileLoadFailed is the rule of the Finding for a test file that fails to load. tests.existing emits it, and the Benchmark counts it as a pair of the Pass rate part. */
export const ruleTestFileLoadFailed = "test-file-load-failed";

/** ruleLockfileMissing is the rule of a package without a lockfile (package.manifest). */
export const ruleLockfileMissing = "lockfile-missing";

/** ruleHelmTemplate is the rule of a chart that does not render (repository.helm); the Benchmark counts its errors. */
export const ruleHelmTemplate = "helm.template";

/** ruleKubernetesInvalid is the rule of a manifest that is not valid (repository.kubernetes). */
export const ruleKubernetesInvalid = "kubernetes.invalid";

/** ruleGitlabSchema and ruleGitlabYAML are the rules of the Findings of repository.gitlab-ci. */
export const ruleGitlabSchema = "gitlab-ci.schema";
export const ruleGitlabYAML = "gitlab-ci.yaml";

/** ruleFlakyTest is the rule of a test that fails in some runs only (tests.flaky). The Benchmark counts it. */
export const ruleFlakyTest = "flaky-test";

/** ruleDriftChanged is the rule of a generated file that differs from the one in the project (schema.drift). */
export const ruleDriftChanged = "schema-drift.changed";

/** ruleJSONWithComments is the rule of the warning for the config file of an unknown tool that is valid JSON only without its comments (artifacts.structured). The Structured files part does not count it: it is a doubt, no proof of a defect. */
export const ruleJSONWithComments = "json-with-comments";

/** ruleTemplatedYAML is the rule of the warning for a YAML file that fails to parse at a template marker (artifacts.structured). Like the comments warning, the Structured files part does not count it: the file may be a Jinja or Ansible template, no config file. */
export const ruleTemplatedYAML = "templated-yaml";

/**
 * ruleExclusiveTests is the rule of a focused test (tests.smells): it makes the
 * suite skip every other test and is not meant to be committed. A focused
 * node:test test has it only when the Suite's command has --test-only. The Test
 * smells part of the Benchmark does not count it: a Gate is no smell.
 */
export const ruleExclusiveTests = "mocha/no-exclusive-tests";

/** ruleCircularImport is the rule of a cycle (modules.cycles); the Import cycles indicator counts it. */
export const ruleCircularImport = "circular-import";

// The rules of the unused-code Findings (quality.unused), which the
// indicators of the Benchmark count.
export const ruleUnusedFile = "unused-file";
export const ruleUnusedExport = "unused-export";
export const ruleUnusedType = "unused-type";
export const ruleUnusedDependency = "unused-dependency";
export const ruleUnusedDevDependency = "unused-dev-dependency";
export const ruleUnusedOptionalPeerDependency =
  "unused-optional-peer-dependency";

// ---- Evidence kinds ----

// The Evidence kinds the Benchmark reads from the advisories (security.dependencies):
// the severity and the scope of the dependency. Other Checks give their
// Findings the scope the same way.
export const evidenceAdvisorySeverity = "advisory_severity";
export const evidenceDependencyScope = "dependency_scope";

// ---- Metrics ----

// The Metrics the Benchmark reads: the Type coverage part scores the first
// two, an indicator shows the third (types.strictness).
export const metricTypeCoveragePercent = "type_coverage_percent";
export const metricTypeCoverageIdentifiers = "type_coverage_identifiers";
export const metricStrictGapErrors = "strict_gap_errors";

/** metricInstallScripts is the number of packages with install scripts (package.install-scripts), an indicator of the Benchmark. */
export const metricInstallScripts = "install_scripts";

/** sourceCodeLinesMetric is the Metric that the Benchmark's "Lines of JavaScript and TypeScript in Source code" side indicator reads (quality.size). */
export const sourceCodeLinesMetric = "lines.source_code:javascript_typescript";

// The Metrics of deps.deprecated and deps.outdated that the Benchmark shows as
// indicators.
export const metricDeprecatedProd = "deprecated_prod";
export const metricDeprecatedDev = "deprecated_dev";
export const metricLibyearsTotal = "libyears_total";
export const metricMajorsBehind = "majors_behind";

/** metricLicensePrefix starts the name of each Metric of security.licenses: the number of packages with one license expression. */
export const metricLicensePrefix = "license:";

/** metricLocalPackages is the Metric that counts the local packages of the lockfile (the project's own folders, which npm did not download): security.licenses leaves them out of its license: Metrics, and security.dependencies leaves their folder entries out of the scan. */
export const metricLocalPackages = "local_packages";

/** licenseNoneInLockfile is the license of an entry whose lockfile holds none. */
export const licenseNoneInLockfile = "none_in_lockfile";

/** metricFunctionsAbovePrefix starts the name of the Metric that counts the functions above a threshold (quality.metrics): the prefix, the kind, "_" and the threshold. The Benchmark turns each such Metric into an indicator. */
export const metricFunctionsAbovePrefix = "functions_above_";

/** metricDuplicationPercentPrefix starts the name of the Metric of the duplicated share of a group of files (quality.clones), which the Benchmark turns into an indicator. */
export const metricDuplicationPercentPrefix = "duplication_percent_";
