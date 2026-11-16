// The in-memory Report of a Run: the types that become report.json. It is one
// half of test seam B (hand-made results in, exit code and rendered reports
// out).
//
// Property names are the report.json names. A Go pointer is `T | null`; a Go
// slice is always an array (Normalize turns a missing one into []). The
// `*Shape` constants are what Go's struct declarations and tags were: the
// order and names of the JSON fields and their `redact` tags. A field added to
// an interface must be added to its shape too; the shapes test walks the
// populated fixture to catch a field missing on either side.

import {
  array,
  bool,
  nullable,
  number,
  object,
  string,
  time,
} from "../gocompat/json.ts";
import type { ReasonCode } from "./reason_codes.ts";

/** FormatID is the report format identifier. */
export const FormatID = "js-prueffactory.report";
/** SchemaVersion is the version of the report contract. */
export const SchemaVersion = "0.13.0";

/**
 * ReasonDeselectedByFast is the reason code of a Check that --fast left out of
 * the Selection. A Check that --only or --exclude left out has "deselected".
 */
export const ReasonDeselectedByFast = "deselected_by_fast";

/**
 * PartReasonDeselectedByFast is the reason of a Benchmark part that is unknown
 * because --fast left its Check out. The Markdown looks for it to explain why
 * there is no single score.
 */
export const PartReasonDeselectedByFast = "deselected by --fast";

// Applicability says whether a Check has something to examine.
export const Applicable = "applicable";
export const NotApplicable = "not_applicable";
export const Unknown = "unknown";
export type Applicability =
  typeof Applicable | typeof NotApplicable | typeof Unknown;

// ExecStatus is the Execution status of a Check execution.
export const StatusNotStarted = "not_started";
export const StatusCompleted = "completed";
export const StatusPartial = "partial";
export const StatusBlocked = "blocked";
export const StatusUnsupported = "unsupported";
export const StatusTimedOut = "timed_out";
export const StatusBudgetExhausted = "budget_exhausted";
export const StatusCancelled = "cancelled";
export const StatusToolError = "tool_error";
export const StatusInfrastructureError = "infrastructure_error";
export type ExecStatus =
  | typeof StatusNotStarted
  | typeof StatusCompleted
  | typeof StatusPartial
  | typeof StatusBlocked
  | typeof StatusUnsupported
  | typeof StatusTimedOut
  | typeof StatusBudgetExhausted
  | typeof StatusCancelled
  | typeof StatusToolError
  | typeof StatusInfrastructureError;

// Outcome is what the results of a Check execution show.
export const OutcomePassed = "passed";
export const OutcomeFailed = "failed";
export const OutcomeObservationsOnly = "observations_only";
export const OutcomeUnknown = "unknown";
export type Outcome =
  | typeof OutcomePassed
  | typeof OutcomeFailed
  | typeof OutcomeObservationsOnly
  | typeof OutcomeUnknown;

// Severity of a Finding. A Gate is a separate boolean.
export const SeverityError = "error";
export const SeverityWarning = "warning";
export const SeverityNote = "note";
export type Severity =
  typeof SeverityError | typeof SeverityWarning | typeof SeverityNote;

// The closed vocabularies of the two fields a Finding of security.dependencies
// carries for readers who recompute the Vulnerabilities part (spec 20, finding
// S2). The schema's enums list the same words.
export const AdvisorySeverityCritical = "critical";
export const AdvisorySeverityHigh = "high";
export const AdvisorySeverityModerate = "moderate";
export const AdvisorySeverityLow = "low";
export const DependencyScopeProd = "prod";
export const DependencyScopeDev = "dev";
/** Unknown is the value of either field when the data names no known word. */
export const FieldUnknown = "unknown";

// Confidence of a Finding.
export const ConfidenceConfirmed = "confirmed";
export const ConfidenceLikely = "likely";
export const ConfidenceSuspected = "suspected";
export type Confidence =
  | typeof ConfidenceConfirmed
  | typeof ConfidenceLikely
  | typeof ConfidenceSuspected;

// FindingKind says what sort of observation a Finding is.
export const KindDefect = "defect";
export const KindSuspicion = "suspicion";
export const KindHint = "hint";
export type FindingKind =
  typeof KindDefect | typeof KindSuspicion | typeof KindHint;

// TestOutcome is the outcome of one test case.
export const TestPassed = "passed";
export const TestFailed = "failed";
export const TestSkipped = "skipped";
export const TestTodo = "todo";
export const TestNeverRun = "never_run";

/**
 * NativeCommandScope says what the native command of a test Finding runs.
 * `test` is the one test. When one test cannot be addressed, `parent_test`
 * is the test around a subtest, with all its subtests, and `file` is the
 * whole test file.
 */
export type NativeCommandScope = "test" | "parent_test" | "file";
export const NativeScopeTest: NativeCommandScope = "test";
export const NativeScopeParentTest: NativeCommandScope = "parent_test";
export const NativeScopeFile: NativeCommandScope = "file";
export type TestOutcome =
  | typeof TestPassed
  | typeof TestFailed
  | typeof TestSkipped
  | typeof TestTodo
  | typeof TestNeverRun;

// RunStatus is the status of the whole Run.
export const RunCompleted = "completed";
export const RunIncomplete = "incomplete";
export const RunCancelled = "cancelled";
export type RunStatus =
  typeof RunCompleted | typeof RunIncomplete | typeof RunCancelled;

/** MaxEvidenceBytes is the cap of one evidence text, in UTF-8 bytes. */
export const MaxEvidenceBytes = 4096;
/** MaxTrustedTitleBytes is the cap of a Finding's title, in UTF-8 bytes. */
export const MaxTrustedTitleBytes = 300;
/**
 * MaxTrustedTextBytes is the cap of the other trusted fields: a Finding's
 * message, a reason of an execution or a Service, a Limitation's message.
 */
export const MaxTrustedTextBytes = 2000;
/**
 * MaxProjectTextBytes is the cap of the fields that are project text by
 * definition: expected, actual, a snippet's text, a test case's full title
 * and an attempt's error.
 */
export const MaxProjectTextBytes = 4096;
/** MaxStackFrames is how many frames of a stack trace the Report keeps. */
export const MaxStackFrames = 30;

/** TrustUntrusted marks text that comes from the project or a tool. */
export const TrustUntrusted = "untrusted_data";

// Status values of a Service.
/** ServiceStarted: the Service came up and passed its probe in every suite that used it. */
export const ServiceStarted = "started";
/** ServiceNotStarted: the Run never started it, with the reason. */
export const ServiceNotStarted = "not_started";
/** ServiceBlocked: a variable of its compose entry could not be resolved. */
export const ServiceBlocked = "blocked";
/** ServiceInfrastructureError: it did not come up in a suite. */
export const ServiceInfrastructureError = "infrastructure_error";

// The closed vocabularies of four fields of report.json (spec 22, finding
// M11). Each is one list: the TypeScript union is derived from it, and a test
// compares it with the enum of the same name in report.schema.json, so a value
// added to one side alone fails. A consumer can write a complete switch over
// each field.

/** FileClasses are the File classes: the `file_class` of a Suppression count. */
export const FileClasses = [
  "source",
  "test_code",
  "test_data",
  "build_output",
  "documentation",
] as const;
export type FileClass = (typeof FileClasses)[number];

/** ServiceStatuses are the values of a Service's `status`. */
export const ServiceStatuses = [
  ServiceStarted,
  ServiceNotStarted,
  ServiceBlocked,
  ServiceInfrastructureError,
] as const;
export type ServiceStatus = (typeof ServiceStatuses)[number];

/** LocationRoles are the values of a Finding location's `role`. */
export const LocationRoles = ["primary", "related"] as const;
export type LocationRole = (typeof LocationRoles)[number];

/** EvidenceKinds are the values of an Evidence item's `kind`. */
export const EvidenceKinds = [
  "advisory_database_date",
  "advisory_ids",
  "advisory_severity",
  "advisory_severity_note",
  "advisory_summary",
  "assertion",
  "created_file",
  "deprecation_text",
  "dependency_kind",
  "dependency_name",
  "dependency_range",
  "dependency_scope",
  "diff",
  "fixed_version",
  "latest_deprecation_text",
  "latest_version",
  "libyears",
  "locked_package",
  "locked_version",
  "lockfile_entry",
  "lockfile_range",
  "package_version",
  "parser_message",
  "registry_data_date",
  "script",
  "script_output",
  "stack_trace",
  "test_run",
  "tool_output",
] as const;
export type EvidenceKind = (typeof EvidenceKinds)[number];

// NetworkIsolation values.
export const IsolationNotProbed = "not_probed";
export const IsolationConfirmed = "confirmed";
export const IsolationNotIsolated = "not_isolated";

// Benchmark statuses.
export const BenchmarkNotRequested = "not_requested";
export const BenchmarkComputed = "computed";
export const BenchmarkIncomplete = "incomplete";

// Verdicts of a Benchmark.
export const VerdictPass = "pass";
export const VerdictFail = "fail";
export const VerdictIncomplete = "incomplete";

// States of a Benchmark part.
/** PartMeasured: the part's Checks completed and the score follows from the part's formula. */
export const PartMeasured = "measured";
/** PartNotApplicable: there is nothing to examine, such as no Helm chart. The part is dropped. */
export const PartNotApplicable = "not_applicable";
/** PartProjectFault: the project's own failure keeps the part from being measured. It scores 0. */
export const PartProjectFault = "project_fault";
/** PartUnknown: the Run did not measure the part; the range widens. */
export const PartUnknown = "unknown";

/** FingerprintV1 is the only fingerprint algorithm of milestone 1. */
export const FingerprintV1 = "v1";

/** Set is the whole Report of one Run. */
export interface Set {
  format: string;
  schema_version: string;
  producer: Producer;
  run: Run;
  source: Source;
  profiles: Profiles;
  selection: Selection;
  contexts: Context[];
  services: Service[];
  summary: Summary;
  benchmark: Benchmark;
  checks: Execution[];
  test_cases: TestCase[];
  findings: Finding[];
  metrics: Metric[];
  inventory: Inventory;
  limitations: Limitation[];
  artifacts: Artifact[];
  report_completeness: ReportCompleteness;
}

/** Producer identifies the build that wrote the Report. */
export interface Producer {
  name: string;
  version: string;
  vcs_revision: string | null;
  /**
   * True when the tarball was packed with --allow-dirty from a tree that
   * differed from vcs_revision, so the commit does not describe the code that
   * wrote the Report. False for a clean build and for a run from the sources.
   */
  vcs_dirty: boolean;
}

/** Run describes the invocation. */
export interface Run {
  id: string;
  command: string;
  started_at: Date;
  finished_at: Date;
  duration_ms: number;
  budget_seconds: number;
  budget_source: string;
  status: RunStatus;
  /**
   * registry_data_date is when the registry data behind deps.deprecated and
   * deps.outdated was fetched (the oldest fetch of the Run, RFC 3339), or null
   * when the Run fetched none. It is not part of the Benchmark fingerprint.
   */
  registry_data_date: string | null;
  exit_code: number;
  host: Host;
  docker: DockerInfo;
}

/** Host is the machine the tool ran on. */
export interface Host {
  os: string;
  arch: string;
}

/** DockerInfo is what the Docker daemon reported. */
export interface DockerInfo {
  server_version: string;
  api_version: string;
  cpus: number;
  memory_bytes: number;
  /**
   * parallel_checks is how many Checks ran at once: the smallest of half the
   * CPUs, the memory divided by 4 GiB and 4, at least 1. 0 when the Run read
   * no facts of a daemon.
   */
  parallel_checks: number;
}

/** Source describes the Original and its Snapshot. */
export interface Source {
  original_path: string;
  snapshot_algorithm: string;
  snapshot_hash: string;
  file_count: number;
  git: GitState | null;
  original_unchanged: boolean;
  changed_paths: string[];
  excluded_paths: string[];
}

/** GitState is the commit and dirty state of the Original. */
export interface GitState {
  commit: string;
  /** dirty is "clean", "dirty" or "unknown". */
  dirty: string;
}

/** Profiles names the versioned defaults the Run used. */
export interface Profiles {
  catalog_version: string;
  execution_profile: string;
  benchmark_profile: string | null;
  toolset_version: string;
}

/** Selection records what was asked for and what that resulted in. */
export interface Selection {
  only: string[];
  exclude: string[];
  effective_checks: string[];
  deselected_checks: string[];
  prerequisites_run: string[];
  is_standard_scope: boolean;
  /**
   * fast says that --fast was used, which is why Checks marked "skipped by
   * --fast" appear in deselected_checks with the reason deselected_by_fast.
   */
  fast: boolean;
}

/** ContextProject and ContextPackage are the two kinds of a Context. */
export const ContextProject = "project";
export const ContextPackage = "package";

/** Context is one concrete combination of runtime, tools and configuration. */
export interface Context {
  id: string;
  /** kind is ContextProject or ContextPackage. */
  kind: string;
  path: string;
  node: NodeRuntime | null;
  npm_version: string | null;
  tools: ToolRef[];
  limits: ContainerLimit;
}

/** NodeRuntime records the Node version of a package Context and where it came from. */
export interface NodeRuntime {
  version: string;
  source: string;
  image: string;
  image_digest: string;
  variant: string;
  not_checked_versions: string[];
}

/** ToolRef names a tool used in a Context. */
export interface ToolRef {
  name: string;
  version: string;
  digest: string | null;
}

/** ContainerLimit is the limit of every container of a Context. */
export interface ContainerLimit {
  cpus: number;
  memory_mb: number;
}

/** Service is a test Service the Run started or decided not to start. */
export interface Service {
  family: string;
  compose_service: string;
  image: string | null;
  image_digest: string | null;
  declared_image: string;
  /**
   * compose_file is the compose file whose definition the Run uses for the
   * Service, below the project root: the file that names its image, else the
   * file that defines it.
   */
  compose_file: string;
  /**
   * other_compose_files lists the other compose files of the project root that
   * also name the Service, sorted. Only the base file and its override file
   * decide; the others change nothing about it.
   */
  other_compose_files: string[];
  context_ids: string[];
  status: ServiceStatus;
  reason: string | null;
}

/** Completeness is "required, completed and ratio". */
export interface Completeness {
  required: number;
  completed: number;
  ratio: number | null;
}

/** Summary is the roll-up of the Report. */
export interface Summary {
  findings_by_severity: SeverityCounts;
  gates: number;
  test_cases: TestCounts;
  scope_completeness: Completeness;
  standard_completeness: Completeness;
  /**
   * planned_catalog_entries is the number of Catalog entries that are planned
   * and not implemented. They have no execution, so Standard completeness
   * does not count them.
   */
  planned_catalog_entries: number;
  network_isolation: string;
}

/** SeverityCounts counts Findings per severity. */
export interface SeverityCounts {
  error: number;
  warning: number;
  note: number;
}

/** TestCounts counts test cases per outcome. */
export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  never_run: number;
}

/**
 * Benchmark is the benchmark section. In test mode it is not requested and
 * every other field stays empty; report.json then has only its first five
 * fields. Benchmark mode fills the detail fields and always writes them.
 */
export interface Benchmark {
  status: string;
  profile_id: string | null;
  score: number | null;
  range: Range | null;
  verdict: string | null;
  areas: BenchmarkArea[];
  /** gate_finding_ids lists the Findings that are Gates. They decide the Verdict. */
  gate_finding_ids: string[];
  /** side_indicators are shown next to the score with weight 0. */
  side_indicators: SideIndicator[];
  fingerprint: BenchmarkFingerprint | null;
  /**
   * profile_constants holds every number the scorer uses besides the parts'
   * x50, which each part shows itself. It is null in test mode.
   */
  profile_constants: ProfileConstants | null;
}

/** ProfileConstants are the constants of the Benchmark profile, as the scorer used them. */
export interface ProfileConstants {
  /** areas are the areas in report order, with the weight each has in the single score. */
  areas: ProfileArea[];
  severity_weights: SeverityWeightsField;
  scope_weights: ScopeWeightsField;
  /** unknown_severity_counts_as is the severity an advisory of severity "unknown" weighs as. */
  unknown_severity_counts_as: string;
  /** unknown_scope_counts_as is the scope a dependency of scope "unknown" weighs as. */
  unknown_scope_counts_as: string;
  manifest_scores: ManifestScores;
  /** damping_rule says how repeated hits of one rule are damped, in fixed words. */
  damping_rule: string;
  /** part_score_rule says how x and x50 become a score, in fixed words. */
  part_score_rule: string;
}

/** ProfileArea is one area of the profile. */
export interface ProfileArea {
  id: string;
  /** label is the name of the area in report.md. */
  label: string;
  weight: number;
  /** required says the area, when it exists, must be fully measured for a single score. */
  required: boolean;
}

/** SeverityWeightsField are the weights of the advisory severities in the value V of the Vulnerabilities part. */
export interface SeverityWeightsField {
  critical: number;
  high: number;
  moderate: number;
  low: number;
}

/** ScopeWeightsField are the weights of the dependency scopes in V. */
export interface ScopeWeightsField {
  prod: number;
  dev: number;
}

/** ManifestScores are the scores of the Manifest part. */
export interface ManifestScores {
  /** broken is the score of a broken or inconsistent package. */
  broken: number;
  /** missing_lockfile is the score of a package without a lockfile. */
  missing_lockfile: number;
  /** clean is the score of every other project. */
  clean: number;
}

/** BenchmarkArea is one of the four areas of the Benchmark. */
export interface BenchmarkArea {
  id: string;
  weight: number;
  /** exists is false when every part of the area is dropped. */
  exists: boolean;
  /** score is the minimum of the area's parts, or null when a part is unknown or the area does not exist. */
  score: number | null;
  /** range holds the area's score with every unknown part at 0 and at 100, or null. */
  range: Range | null;
  fully_measured: boolean;
  /** contribution is the area's share of the single score, or null. */
  contribution: number | null;
  parts: BenchmarkPart[];
}

/** BenchmarkPart is one scored part of an area. */
export interface BenchmarkPart {
  id: string;
  label: string;
  raw_value: number | null;
  raw_unit: string;
  n_eff: number | null;
  x50: number | null;
  score: number | null;
  state: string;
  reason: string | null;
  source_checks: string[];
}

/** SideIndicator is a measurement shown next to the score with weight 0. */
export interface SideIndicator {
  id: string;
  label: string;
  value: number | null;
  unit: string;
  /** state is measured, not_applicable or unknown. */
  state: string;
  reason: string | null;
  source_checks: string[];
}

/** BenchmarkFingerprint is the identity of everything that shapes a score. */
export interface BenchmarkFingerprint {
  hash: string;
  fields: FingerprintFields;
}

/** FingerprintFields are the inputs of the Benchmark fingerprint. */
export interface FingerprintFields {
  profile_id: string;
  catalog_version: string;
  toolset_version: string;
  /** execution_profile_id is the Execution profile whose Gate rules the Run used. */
  execution_profile_id: string;
  /**
   * deselected_checks are the IDs of the implemented Checks the Selection left
   * out by --only, --exclude or --fast, sorted. Empty for a default Run.
   */
  deselected_checks: string[];
  image_digests: string[];
  eslint_config_hashes: string[];
  security_rule_hashes: string[];
  advisory_database_date: string | null;
  typescript6_version: string | null;
  gitlab_ci_schema_hash: string | null;
  kubernetes_schema_version: string | null;
  typed_lint_rules_hash: string | null;
  runtimes: RuntimeFingerprint[];
}

/** RuntimeFingerprint is the Node and npm version a Context ran Checks with. */
export interface RuntimeFingerprint {
  node_version: string;
  npm_version: string;
}

/** Range is the interval a score can lie in when parts are unmeasured. */
export interface Range {
  low: number;
  high: number;
}

/** Tool is the external tool behind a Check execution. */
export interface Tool {
  name: string;
  version: string | null;
  exit_code: number | null;
}

/** Execution is one Check performed in one Context. */
export interface Execution {
  id: string;
  check_id: string;
  family: string;
  context_id: string;
  selected: boolean;
  applicability: Applicability;
  status: ExecStatus;
  outcome: Outcome;
  reason_code: ReasonCode | null;
  reason: string | null;
  gate: number;
  finding_ids: string[];
  started_at: Date | null;
  duration_ms: number | null;
  tool: Tool | null;
  command: string[];
  artifact_ids: string[];
}

/** TestCase is a failed or non-passed test. */
export interface TestCase {
  id: string;
  execution_id: string;
  file: string;
  /** suite names the test suite: the npm script it came from, or "scripts.test". */
  suite: string;
  full_title: string;
  suite_path: string[];
  outcome: TestOutcome;
  never_run_reason: string | null;
  flaky: boolean;
  attempts: TestAttempt[];
  finding_ids: string[];
}

/** TestAttempt is one try of a test. */
export interface TestAttempt {
  outcome: TestOutcome;
  duration_ms: number;
  error: string | null;
}

/** Finding is a normalized observation from a Check execution. */
export interface Finding {
  id: string;
  check_id: string;
  execution_id: string;
  context_id: string;
  rule_id: string | null;
  fingerprint: Fingerprint;
  kind: FindingKind;
  severity: Severity;
  confidence: Confidence;
  gate: boolean;
  in_test_data: boolean;
  /**
   * in_test_code marks a Finding whose primary location is Test code. The
   * engine sets it once the Report is assembled; a Check may set it earlier,
   * and the engine never clears it.
   */
  in_test_code: boolean;
  /**
   * in_documentation marks a Finding whose primary location is Documentation:
   * a prose file or a non-code file below a folder named docs or doc. The
   * engine sets it with in_test_code, for every Check, and never clears it.
   */
  in_documentation: boolean;
  /**
   * advisory_severity is the severity of the advisory of a Finding of
   * security.dependencies: "critical", "high", "moderate", "low" or "unknown" when the
   * advisory data names a word the Check does not know. It is null on every
   * other Finding. The schema fixes the values, so redaction never rewrites
   * it, and the Benchmark scorer reads it instead of the Evidence text.
   */
  advisory_severity: string | null;
  /**
   * dependency_scope is "prod", "dev" or "unknown" for a Finding of
   * security.dependencies and null on every other Finding. Like
   * advisory_severity it is closed by the schema and read by the scorer.
   */
  dependency_scope: string | null;
  title: string;
  message: string;
  locations: Location[];
  expected: string | null;
  actual: string | null;
  evidence: Evidence[];
  reproduction: Reproduction;
  limitations: string[];
  /** suite is the test suite that produced a test Finding, or null. */
  suite: string | null;
}

/** Fingerprint identifies a Finding across Runs. */
export interface Fingerprint {
  algorithm: string;
  value: string;
}

/** Location says where in the project a Finding points. */
export interface Location {
  role: LocationRole;
  /** path_base is always "project_root" in milestone 1. */
  path_base: string;
  path: string;
  start: Position | null;
  end: Position | null;
  /**
   * file_sha256 is the SHA-256 of the file in the Snapshot. It is null when
   * the path is not a regular file of the Snapshot (a symbolic link, a file
   * made in the Working copy, a file that vanished): there is no Snapshot
   * content to compare. It is never an empty string.
   */
  file_sha256: string | null;
  snippet: Snippet | null;
}

/** Position is a 1-based line and column. An unknown column is null. */
export interface Position {
  line: number;
  column: number | null;
}

/** Snippet is an excerpt of the file starting at start_line. */
export interface Snippet {
  start_line: number;
  text: string;
}

/** Evidence is the concrete material behind a Finding. */
export interface Evidence {
  kind: EvidenceKind;
  text: string;
  origin: string;
  trust: string;
  /** original_size is the UTF-8 size of a text that was cut, or null. */
  original_size: number | null;
  artifact_id: string | null;
}

/** Reproduction tells an agent how to verify a fix. */
export interface Reproduction {
  rerun_command: string[];
  test: TestRepro | null;
  verified_by: string[];
}

/** TestRepro is the native way to re-run one test. */
export interface TestRepro {
  runner: string;
  file: string;
  full_title: string;
  native_command: string[];
  native_command_scope: NativeCommandScope;
}

/** Metric is a measurement. */
export interface Metric {
  id: string;
  check_id: string;
  context_id: string;
  name: string;
  value: number | null;
  reason: string | null;
  unit: string;
}

/** Inventory describes what the project contains. */
export interface Inventory {
  tests: PackageTests[];
  /** test_suites holds the same counts per test suite of each package. */
  test_suites: SuiteTests[];
  test_files: TestFileCount[];
  suppressions: SuppressionCount[];
  file_hashes: FileHash[];
  size: SizeCount[];
  /** moved_test_files are the Source files a suite's test runner turned into Test code. */
  moved_test_files: MovedTestFile[];
}

/** MovedTestFile is a file that was Source code by its place and became Test code. */
export interface MovedTestFile {
  context_id: string;
  path: string;
  /** suite is the origin of the suite that loads the file. */
  suite: string;
  /** kind says how the runner loads it: spec, file, require or import. */
  kind: string;
}

/** PackageTests counts the tests of one package. */
export interface PackageTests {
  context_id: string;
  found: number;
  run: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  focused: number;
  never_run: number;
}

/** SuiteTests counts the tests of one test suite of a package. */
export interface SuiteTests {
  context_id: string;
  suite: string;
  found: number;
  run: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  focused: number;
  never_run: number;
}

/** TestFileCount counts the tests of one test file in one test suite of a package. */
export interface TestFileCount {
  context_id: string;
  suite: string;
  file: string;
  found: number;
  passed: number;
  /** passed_focused counts the passed tests that were focused (.only). */
  passed_focused: number;
}

/** SuppressionCount counts Suppressions of one kind in one File class. */
export interface SuppressionCount {
  kind: string;
  file_class: FileClass;
  count: number;
}

/** FileHash is the SHA-256 of a test, config, manifest or lockfile. */
export interface FileHash {
  path: string;
  role: string;
  sha256: string;
}

/** SizeCount is a line count per File class or extension. */
export interface SizeCount {
  /** group is "file_class" or "extension". */
  group: string;
  name: string;
  lines: number;
  non_blank_lines: number;
}

/** Limitation is an explicitly reported gap. */
export interface Limitation {
  reason_code: ReasonCode;
  message: string;
  check_id: string | null;
  path: string | null;
}

/** Artifact is a file the Run copied into the report folder. */
export interface Artifact {
  id: string;
  path: string;
  media_type: string;
  sha256: string;
  size: number;
  check_id: string;
  redacted: boolean;
  truncated: boolean;
  /**
   * content is the file's bytes while the Report is built, or null. The
   * writer saves it at path inside the report folder; finalize fills sha256
   * and size from it. It never appears in report.json.
   */
  content: Uint8Array | null;
  /**
   * maxBytes asks finalize to cut the content to at most that many bytes,
   * after redaction, and to mark the artifact truncated. Only a Check that
   * saves a tool's raw output sets it. It never appears in report.json.
   */
  maxBytes?: number;
  /**
   * uncutBytes is how many bytes the content had before redaction cut it to
   * maxBytes plus the longest registered spelling (see Redactor.applyArtifact).
   * capArtifacts then says the tool wrote that many. It never appears in
   * report.json.
   */
  uncutBytes?: number;
}

/** ReportCompleteness says whether the Report holds everything it should. */
export interface ReportCompleteness {
  all_findings_included: boolean;
  truncated_evidence_items: number;
  redaction: Redaction;
  /**
   * trusted_text_repaired counts the trusted fields (title, message, reason,
   * a Limitation's message) the engine had to change when it assembled the
   * Report: control and format characters dropped, line breaks made spaces,
   * the text cut to its cap. A Check that writes project text into one of
   * them makes it count. 0 when every trusted field was fine.
   */
  trusted_text_repaired: number;
}

/** Redaction records whether secrets were redacted. */
export interface Redaction {
  applied: boolean;
  count: number;
  reason: string | null;
  /**
   * unread_values counts the values the secret scan flagged and the tool
   * could not read, so it did not redact them. Above 0, the Report may
   * still hold them.
   */
  unread_values: number;
  /**
   * env_names_left_readable are the names of the variables of env files and
   * Service environments whose values the env rule left readable, sorted. The
   * Limitation env_values_left_readable names ten of them; this is the list.
   */
  env_names_left_readable: string[];
}

// Shapes: the JSON fields of each type in Go's declaration order, with the
// redact tags of types.go.

const strings = array(string);

export const ProducerShape = object<Producer>([
  ["name", string, "vocabulary"],
  ["version", string],
  ["vcs_revision", nullable(string)],
  ["vcs_dirty", bool],
]);

export const HostShape = object<Host>([
  ["os", string, "vocabulary"],
  ["arch", string, "vocabulary"],
]);

export const DockerInfoShape = object<DockerInfo>([
  ["server_version", string],
  ["api_version", string],
  ["cpus", number],
  ["memory_bytes", number],
  ["parallel_checks", number],
]);

export const RunShape = object<Run>([
  ["id", string, "identifier"],
  ["command", string],
  ["started_at", time],
  ["finished_at", time],
  ["duration_ms", number],
  ["budget_seconds", number],
  ["budget_source", string],
  ["status", string],
  ["registry_data_date", nullable(string)],
  ["exit_code", number],
  ["host", HostShape],
  ["docker", DockerInfoShape],
]);

export const GitStateShape = object<GitState>([
  ["commit", string, "identifier"],
  ["dirty", string],
]);

export const SourceShape = object<Source>([
  ["original_path", string, "identifier"],
  ["snapshot_algorithm", string, "vocabulary"],
  ["snapshot_hash", string],
  ["file_count", number],
  ["git", nullable(GitStateShape)],
  ["original_unchanged", bool],
  ["changed_paths", strings, "identifier"],
  ["excluded_paths", strings, "identifier"],
]);

export const ProfilesShape = object<Profiles>([
  ["catalog_version", string, "vocabulary"],
  ["execution_profile", string, "vocabulary"],
  ["benchmark_profile", nullable(string), "vocabulary"],
  ["toolset_version", string, "vocabulary"],
]);

export const SelectionShape = object<Selection>([
  ["only", strings, "identifier"],
  ["exclude", strings, "identifier"],
  ["effective_checks", strings, "vocabulary"],
  ["deselected_checks", strings, "vocabulary"],
  ["prerequisites_run", strings, "vocabulary"],
  ["is_standard_scope", bool],
  ["fast", bool],
]);

export const NodeRuntimeShape = object<NodeRuntime>([
  ["version", string],
  ["source", string],
  ["image", string, "identifier"],
  ["image_digest", string, "identifier"],
  ["variant", string],
  ["not_checked_versions", strings],
]);

export const ToolRefShape = object<ToolRef>([
  ["name", string, "vocabulary"],
  ["version", string],
  ["digest", nullable(string), "identifier"],
]);

export const ContainerLimitShape = object<ContainerLimit>([
  ["cpus", number],
  ["memory_mb", number],
]);

export const ContextShape = object<Context>([
  ["id", string, "identifier"],
  ["kind", string],
  ["path", string, "identifier"],
  ["node", nullable(NodeRuntimeShape)],
  ["npm_version", nullable(string)],
  ["tools", array(ToolRefShape)],
  ["limits", ContainerLimitShape],
]);

export const ServiceShape = object<Service>([
  ["family", string, "vocabulary"],
  ["compose_service", string, "identifier"],
  ["image", nullable(string), "identifier"],
  ["image_digest", nullable(string), "identifier"],
  ["declared_image", string, "identifier"],
  ["compose_file", string, "identifier"],
  ["other_compose_files", strings, "identifier"],
  ["context_ids", strings, "identifier"],
  ["status", string, "vocabulary"],
  ["reason", nullable(string)],
]);

export const CompletenessShape = object<Completeness>([
  ["required", number],
  ["completed", number],
  ["ratio", nullable(number)],
]);

export const SeverityCountsShape = object<SeverityCounts>([
  ["error", number],
  ["warning", number],
  ["note", number],
]);

export const TestCountsShape = object<TestCounts>([
  ["passed", number],
  ["failed", number],
  ["skipped", number],
  ["todo", number],
  ["never_run", number],
]);

export const SummaryShape = object<Summary>([
  ["findings_by_severity", SeverityCountsShape],
  ["gates", number],
  ["test_cases", TestCountsShape],
  ["scope_completeness", CompletenessShape],
  ["standard_completeness", CompletenessShape],
  ["planned_catalog_entries", number],
  ["network_isolation", string],
]);

export const RangeShape = object<Range>([
  ["low", number],
  ["high", number],
]);

export const BenchmarkPartShape = object<BenchmarkPart>([
  ["id", string, "vocabulary"],
  ["label", string],
  ["raw_value", nullable(number)],
  ["raw_unit", string, "vocabulary"],
  ["n_eff", nullable(number)],
  ["x50", nullable(number)],
  ["score", nullable(number)],
  ["state", string],
  ["reason", nullable(string)],
  ["source_checks", strings, "vocabulary"],
]);

export const BenchmarkAreaShape = object<BenchmarkArea>([
  ["id", string],
  ["weight", number],
  ["exists", bool],
  ["score", nullable(number)],
  ["range", nullable(RangeShape)],
  ["fully_measured", bool],
  ["contribution", nullable(number)],
  ["parts", array(BenchmarkPartShape)],
]);

export const SideIndicatorShape = object<SideIndicator>([
  ["id", string, "vocabulary"],
  ["label", string],
  ["value", nullable(number)],
  ["unit", string, "vocabulary"],
  ["state", string],
  ["reason", nullable(string)],
  ["source_checks", strings, "vocabulary"],
]);

export const RuntimeFingerprintShape = object<RuntimeFingerprint>([
  ["node_version", string],
  ["npm_version", string],
]);

export const FingerprintFieldsShape = object<FingerprintFields>([
  ["profile_id", string, "vocabulary"],
  ["catalog_version", string, "vocabulary"],
  ["toolset_version", string, "vocabulary"],
  ["execution_profile_id", string, "vocabulary"],
  ["deselected_checks", strings, "vocabulary"],
  ["image_digests", strings, "identifier"],
  ["eslint_config_hashes", strings, "identifier"],
  ["security_rule_hashes", strings, "identifier"],
  ["advisory_database_date", nullable(string)],
  ["typescript6_version", nullable(string), "vocabulary"],
  ["gitlab_ci_schema_hash", nullable(string), "identifier"],
  ["kubernetes_schema_version", nullable(string), "identifier"],
  ["typed_lint_rules_hash", nullable(string), "identifier"],
  ["runtimes", array(RuntimeFingerprintShape)],
]);

export const BenchmarkFingerprintShape = object<BenchmarkFingerprint>([
  ["hash", string],
  ["fields", FingerprintFieldsShape],
]);

// Go's Benchmark.MarshalJSON writes only the first five fields of a test mode
// Report.
const benchmarkModeOnly = {
  omit: (b: Benchmark) => b.status === BenchmarkNotRequested,
};

export const ProfileAreaShape = object<ProfileArea>([
  ["id", string, "vocabulary"],
  ["label", string, "vocabulary"],
  ["weight", number],
  ["required", bool],
]);

export const SeverityWeightsShape = object<SeverityWeightsField>([
  ["critical", number],
  ["high", number],
  ["moderate", number],
  ["low", number],
]);

export const ScopeWeightsShape = object<ScopeWeightsField>([
  ["prod", number],
  ["dev", number],
]);

export const ManifestScoresShape = object<ManifestScores>([
  ["broken", number],
  ["missing_lockfile", number],
  ["clean", number],
]);

export const ProfileConstantsShape = object<ProfileConstants>([
  ["areas", array(ProfileAreaShape)],
  ["severity_weights", SeverityWeightsShape],
  ["scope_weights", ScopeWeightsShape],
  ["unknown_severity_counts_as", string, "vocabulary"],
  ["unknown_scope_counts_as", string, "vocabulary"],
  ["manifest_scores", ManifestScoresShape],
  ["damping_rule", string, "vocabulary"],
  ["part_score_rule", string, "vocabulary"],
]);

export const BenchmarkShape = object<Benchmark>([
  ["status", string],
  ["profile_id", nullable(string), "vocabulary"],
  ["score", nullable(number)],
  ["range", nullable(RangeShape)],
  ["verdict", nullable(string)],
  ["areas", array(BenchmarkAreaShape), benchmarkModeOnly],
  ["gate_finding_ids", strings, benchmarkModeOnly],
  ["side_indicators", array(SideIndicatorShape), benchmarkModeOnly],
  ["fingerprint", nullable(BenchmarkFingerprintShape), benchmarkModeOnly],
  ["profile_constants", nullable(ProfileConstantsShape), benchmarkModeOnly],
]);

export const ToolShape = object<Tool>([
  ["name", string, "vocabulary"],
  ["version", nullable(string)],
  ["exit_code", nullable(number)],
]);

export const ExecutionShape = object<Execution>([
  ["id", string, "identifier"],
  ["check_id", string, "vocabulary"],
  ["family", string, "vocabulary"],
  ["context_id", string, "identifier"],
  ["selected", bool],
  ["applicability", string],
  ["status", string],
  ["outcome", string],
  ["reason_code", nullable(string), "vocabulary"],
  ["reason", nullable(string)],
  ["gate", number],
  ["finding_ids", strings, "identifier"],
  ["started_at", nullable(time)],
  ["duration_ms", nullable(number)],
  ["tool", nullable(ToolShape)],
  ["command", strings],
  ["artifact_ids", strings, "identifier"],
]);

export const TestAttemptShape = object<TestAttempt>([
  ["outcome", string],
  ["duration_ms", number],
  ["error", nullable(string)],
]);

export const TestCaseShape = object<TestCase>([
  ["id", string, "identifier"],
  ["execution_id", string, "identifier"],
  ["file", string, "identifier"],
  ["suite", string, "identifier"],
  ["full_title", string],
  ["suite_path", strings],
  ["outcome", string],
  ["never_run_reason", nullable(string)],
  ["flaky", bool],
  ["attempts", array(TestAttemptShape)],
  ["finding_ids", strings, "identifier"],
]);

export const FingerprintShape = object<Fingerprint>([
  ["algorithm", string],
  ["value", string],
]);

export const PositionShape = object<Position>([
  ["line", number],
  ["column", nullable(number)],
]);

export const SnippetShape = object<Snippet>([
  ["start_line", number],
  ["text", string],
]);

export const LocationShape = object<Location>([
  ["role", string, "vocabulary"],
  ["path_base", string],
  ["path", string, "identifier"],
  ["start", nullable(PositionShape)],
  ["end", nullable(PositionShape)],
  ["file_sha256", nullable(string), "identifier"],
  ["snippet", nullable(SnippetShape)],
]);

export const EvidenceShape = object<Evidence>([
  ["kind", string, "vocabulary"],
  ["text", string],
  ["origin", string, "vocabulary"],
  ["trust", string],
  ["original_size", nullable(number)],
  ["artifact_id", nullable(string), "identifier"],
]);

export const TestReproShape = object<TestRepro>([
  ["runner", string],
  ["file", string, "identifier"],
  ["full_title", string],
  ["native_command", strings],
  ["native_command_scope", string, "vocabulary"],
]);

export const ReproductionShape = object<Reproduction>([
  ["rerun_command", strings],
  ["test", nullable(TestReproShape)],
  ["verified_by", strings, "vocabulary"],
]);

export const FindingShape = object<Finding>([
  ["id", string, "identifier"],
  ["check_id", string, "vocabulary"],
  ["execution_id", string, "identifier"],
  ["context_id", string, "identifier"],
  ["rule_id", nullable(string), "identifier"],
  ["fingerprint", FingerprintShape],
  ["kind", string],
  ["severity", string],
  ["confidence", string],
  ["gate", bool],
  ["in_test_data", bool],
  ["in_test_code", bool],
  ["in_documentation", bool],
  ["advisory_severity", nullable(string)],
  ["dependency_scope", nullable(string)],
  ["title", string],
  ["message", string],
  ["locations", array(LocationShape)],
  ["expected", nullable(string)],
  ["actual", nullable(string)],
  ["evidence", array(EvidenceShape)],
  ["reproduction", ReproductionShape],
  ["limitations", strings],
  ["suite", nullable(string), "identifier"],
]);

export const MetricShape = object<Metric>([
  ["id", string, "identifier"],
  ["check_id", string, "vocabulary"],
  ["context_id", string, "identifier"],
  ["name", string, "vocabulary"],
  ["value", nullable(number)],
  ["reason", nullable(string)],
  ["unit", string, "vocabulary"],
]);

export const PackageTestsShape = object<PackageTests>([
  ["context_id", string, "identifier"],
  ["found", number],
  ["run", number],
  ["passed", number],
  ["failed", number],
  ["skipped", number],
  ["todo", number],
  ["focused", number],
  ["never_run", number],
]);

export const SuiteTestsShape = object<SuiteTests>([
  ["context_id", string, "identifier"],
  ["suite", string, "identifier"],
  ["found", number],
  ["run", number],
  ["passed", number],
  ["failed", number],
  ["skipped", number],
  ["todo", number],
  ["focused", number],
  ["never_run", number],
]);

export const TestFileCountShape = object<TestFileCount>([
  ["context_id", string, "identifier"],
  ["suite", string, "identifier"],
  ["file", string, "identifier"],
  ["found", number],
  ["passed", number],
  ["passed_focused", number],
]);

export const SuppressionCountShape = object<SuppressionCount>([
  ["kind", string, "vocabulary"],
  ["file_class", string, "vocabulary"],
  ["count", number],
]);

export const FileHashShape = object<FileHash>([
  ["path", string, "identifier"],
  ["role", string, "vocabulary"],
  ["sha256", string],
]);

export const SizeCountShape = object<SizeCount>([
  ["group", string],
  ["name", string, "identifier"],
  ["lines", number],
  ["non_blank_lines", number],
]);

export const MovedTestFileShape = object<MovedTestFile>([
  ["context_id", string, "identifier"],
  ["path", string, "identifier"],
  ["suite", string, "identifier"],
  ["kind", string, "vocabulary"],
]);

export const InventoryShape = object<Inventory>([
  ["tests", array(PackageTestsShape)],
  ["test_suites", array(SuiteTestsShape)],
  ["test_files", array(TestFileCountShape)],
  ["suppressions", array(SuppressionCountShape)],
  ["file_hashes", array(FileHashShape)],
  ["size", array(SizeCountShape)],
  ["moved_test_files", array(MovedTestFileShape)],
]);

export const LimitationShape = object<Limitation>([
  ["reason_code", string, "vocabulary"],
  ["message", string],
  ["check_id", nullable(string), "vocabulary"],
  ["path", nullable(string), "identifier"],
]);

/** ArtifactShape has no content field: the bytes never appear in report.json. */
export const ArtifactShape = object<Artifact>([
  ["id", string, "identifier"],
  ["path", string, "identifier"],
  ["media_type", string, "vocabulary"],
  ["sha256", string],
  ["size", number],
  ["check_id", string, "vocabulary"],
  ["redacted", bool],
  ["truncated", bool],
]);

export const RedactionShape = object<Redaction>([
  ["applied", bool],
  ["count", number],
  ["reason", nullable(string)],
  ["unread_values", number],
  ["env_names_left_readable", strings, "identifier"],
]);

export const ReportCompletenessShape = object<ReportCompleteness>([
  ["all_findings_included", bool],
  ["truncated_evidence_items", number],
  ["redaction", RedactionShape],
  ["trusted_text_repaired", number],
]);

/** ReportShape is the whole of report.json. */
export const ReportShape = object<Set>([
  ["format", string],
  ["schema_version", string],
  ["producer", ProducerShape],
  ["run", RunShape],
  ["source", SourceShape],
  ["profiles", ProfilesShape],
  ["selection", SelectionShape],
  ["contexts", array(ContextShape)],
  ["services", array(ServiceShape)],
  ["summary", SummaryShape],
  ["benchmark", BenchmarkShape],
  ["checks", array(ExecutionShape)],
  ["test_cases", array(TestCaseShape)],
  ["findings", array(FindingShape)],
  ["metrics", array(MetricShape)],
  ["inventory", InventoryShape],
  ["limitations", array(LimitationShape)],
  ["artifacts", array(ArtifactShape)],
  ["report_completeness", ReportCompletenessShape],
]);
