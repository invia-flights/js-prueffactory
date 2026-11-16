// Result sets for the golden Reports of states a Run writes and the other
// fixtures did not have: a cancelled Run, a partial Check, a --fast Run, a
// suite with Services in two packages, an artifact cut at its size limit and
// a Report in which redaction was applied.
//
// Each set is built the way the engine builds it: the Check's own helpers make
// the Result of an unreadable tool output, the Redactor and redactionOutcome
// make the redaction, and the reason codes and texts are those of
// schedule.ts and execution.ts. engineStateProblems (see
// engine_states.testutil.ts) holds every one of them to that.

import { unreadableResult } from "../../checks/tool_output.ts";
import { redactionOutcome } from "../../engine/redaction.ts";
import { Redactor } from "../../redact/redact.ts";
import { serviceFamilyNamed } from "../../toolset/services.ts";
import { finalize } from "../finalize.ts";
import { newFingerprint } from "../fingerprint.ts";
import {
  Applicable,
  ConfidenceSuspected,
  type Execution,
  type Finding,
  KindSuspicion,
  RunCancelled,
  type Set,
  SeverityWarning,
  StatusBlocked,
  StatusCancelled,
  StatusCompleted,
  StatusNotStarted,
  StatusPartial,
  TestFailed,
  TrustUntrusted,
} from "../types.ts";
import {
  newArtifact,
  newContext,
  newExecution,
  newService,
  newTestCase,
} from "../zero.ts";
import { finding } from "./findings.testutil.ts";
import { minimal, SHA } from "./sample.testutil.ts";

function family(check: string): string {
  const dot = check.indexOf(".");
  return dot < 0 ? check : check.slice(0, dot);
}

/** execution is an execution of the package or project Context, with a temporary ID. */
function execution(
  id: string,
  check: string,
  context: string,
  fields: Partial<Execution> = {},
): Execution {
  return newExecution({
    id,
    check_id: check,
    family: family(check),
    context_id: context,
    selected: true,
    applicability: Applicable,
    status: StatusCompleted,
    ...fields,
  });
}

/** findingOf is finding for another Check than syntax.parse. */
function findingOf(
  check: string,
  executionID: string,
  context: string,
  rule: string,
  path: string,
  title: string,
  gate: boolean,
): Finding {
  const f = finding(path, title, gate);
  f.check_id = check;
  f.execution_id = executionID;
  f.context_id = context;
  f.rule_id = rule;
  f.fingerprint = newFingerprint(check, rule, path, title);
  f.reproduction.rerun_command = [
    "js-prueffactory",
    "test",
    "/work/demo",
    "--only",
    check,
  ];
  f.reproduction.verified_by = [check];
  return f;
}

/**
 * cancelled is a Run that was interrupted: one Check completed with a Gate,
 * one was running and one had not started when the signal came. The exit code
 * is 130 and the Gate does not change it.
 */
export function cancelled(): Set {
  const s = minimal();
  s.run.status = RunCancelled;
  s.checks.push(
    execution("e2", "tests.existing", "C-0002", {
      status: StatusCancelled,
      reason_code: "cancelled",
      reason: "the Run was cancelled",
    }),
    execution("e3", "lint.correctness", "C-0002", {
      status: StatusCancelled,
      reason_code: "cancelled",
      reason: "the Run was cancelled before this Check started",
    }),
  );
  s.selection.effective_checks = [
    "lint.correctness",
    "syntax.parse",
    "tests.existing",
  ];
  s.findings = [
    finding("src/broken.js", "Syntax error in src/broken.js", true),
  ];
  finalize(s);
  return s;
}

/**
 * partial is a Check that examined some files and not others: security.patterns
 * could not parse one file (security_patterns.ts). Its Findings stay, the
 * Limitation says what is missing and the Run is incomplete.
 */
export function partial(): Set {
  const s = minimal();
  s.checks.push(
    execution("e2", "security.patterns", "C-0002", {
      status: StatusPartial,
      reason_code: "files_not_parsed",
      reason:
        "1 file could not be parsed, so what it holds was not checked; see the Limitation files_not_parsed",
    }),
  );
  s.selection.effective_checks = ["security.patterns", "syntax.parse"];
  const hit = findingOf(
    "security.patterns",
    "e2",
    "C-0002",
    "eval-call",
    "src/run.js",
    "eval of a dynamic string",
    false,
  );
  hit.kind = KindSuspicion;
  hit.severity = SeverityWarning;
  hit.confidence = ConfidenceSuspected;
  hit.message = "eval is called with a value that is not a literal.";
  hit.limitations = ["files_not_parsed"];
  s.findings = [hit];
  s.limitations = [
    {
      reason_code: "files_not_parsed",
      message:
        "njsscan or semgrep could not parse these files and did not scan them: src/generated/parser.js",
      check_id: "security.patterns",
      path: null,
    },
  ];
  finalize(s);
  return s;
}

/**
 * fast is a --fast Run: the Checks the flag skips are deselected with the
 * reason deselected_by_fast, the Selection says so and the Run is not of the
 * standard scope (execution.ts deselectedResult).
 */
export function fast(): Set {
  const s = minimal();
  const skipped = [
    ["api.fuzz", "C-0001"],
    ["tests.mutation", "C-0002"],
  ] as const;
  skipped.forEach(([check, context], i) => {
    s.checks.push(
      execution(`e${String(i + 2)}`, check, context, {
        selected: false,
        status: StatusNotStarted,
        reason_code: "deselected_by_fast",
        reason: "skipped by --fast",
      }),
    );
  });
  s.selection.fast = true;
  s.selection.is_standard_scope = false;
  s.selection.deselected_checks = ["api.fuzz", "tests.mutation"];
  s.selection.effective_checks = ["syntax.parse"];
  finalize(s);
  return s;
}

/**
 * services is a suite of two packages that uses Services: a failing test with
 * the command that re-runs it, a Service that started, one that was not
 * needed and one that was blocked and blocked the suite of the second
 * package, and the Suppression, file hash and size tables of the Inventory.
 */
export function services(): Set {
  const s = minimal();
  s.contexts.push(newContext({ id: "C-0003", kind: "package", path: "api" }));
  s.checks.push(
    execution("e2", "tests.existing", "C-0002"),
    execution("e3", "tests.existing", "C-0003", {
      status: StatusBlocked,
      reason_code: "service_variable_unresolved",
      reason:
        "Service mongo needs MONGO_URL, and neither the project's .env file nor a default in the compose file answers",
    }),
  );
  s.selection.effective_checks = ["syntax.parse", "tests.existing"];

  const valkey = serviceFamilyNamed("valkey");
  const mongodb = serviceFamilyNamed("mongodb");
  if (valkey === undefined || mongodb === undefined) {
    throw new Error("resultsettest: the toolset has no valkey or mongodb");
  }
  s.services = [
    newService({
      family: "valkey",
      compose_service: "cache",
      image: `${valkey.image.repo}:${valkey.image.tag}`,
      image_digest: valkey.image.digest,
      declared_image: "valkey/valkey:8",
      compose_file: "compose.yaml",
      context_ids: ["C-0002"],
      status: "started",
    }),
    newService({
      family: "mongodb",
      compose_service: "mongo",
      image: `${mongodb.image.repo}:${mongodb.image.tag}`,
      image_digest: mongodb.image.digest,
      declared_image: "mongo:8",
      compose_file: "compose.override.yaml",
      other_compose_files: ["compose.yaml"],
      context_ids: ["C-0003"],
      status: "blocked",
      reason:
        "the compose entry uses MONGO_URL, which neither the project's .env file nor a default answers; the host environment is never used",
    }),
    newService({
      family: "postgres",
      compose_service: "db",
      declared_image: "postgres:17",
      compose_file: "compose.yaml",
      other_compose_files: ["docker-compose.yml"],
      status: "not_started",
      reason: "no test suite ran in this Run, so the Service was not needed",
    }),
  ];

  const fails = findingOf(
    "tests.existing",
    "e2",
    "C-0002",
    "test-failed",
    "test/cache.test.js",
    "Test fails: cache expires an entry after its ttl",
    true,
  );
  fails.suite = "scripts.test";
  fails.message =
    "The test \"cache expires an entry after its ttl\" fails: expected undefined to equal 'stale'";
  fails.expected = "undefined";
  fails.actual = "'stale'";
  fails.reproduction.test = {
    runner: "mocha",
    file: "test/cache.test.js",
    full_title: "cache expires an entry after its ttl",
    native_command: [
      "npx",
      "mocha",
      "--fgrep",
      "cache expires an entry after its ttl",
      "test/cache.test.js",
    ],
    native_command_scope: "test",
  };
  s.findings = [fails];
  s.test_cases = [
    newTestCase({
      id: "t1",
      execution_id: "e2",
      file: "test/cache.test.js",
      suite: "scripts.test",
      full_title: "cache expires an entry after its ttl",
      suite_path: ["cache"],
      outcome: TestFailed,
      attempts: [
        {
          outcome: TestFailed,
          duration_ms: 31,
          error: "AssertionError: expected undefined to equal 'stale'",
        },
      ],
      finding_ids: [fails.id],
    }),
  ];
  s.inventory.tests = [
    {
      context_id: "C-0002",
      found: 12,
      run: 12,
      passed: 11,
      failed: 1,
      skipped: 0,
      todo: 0,
      focused: 0,
      never_run: 0,
    },
    {
      context_id: "C-0003",
      found: 5,
      run: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      todo: 0,
      focused: 0,
      never_run: 5,
    },
  ];
  s.inventory.suppressions = [
    { kind: "eslint-disable", file_class: "source", count: 3 },
    { kind: "ts-ignore", file_class: "test_code", count: 1 },
  ];
  s.inventory.file_hashes = [
    { path: "package.json", role: "manifest", sha256: SHA },
    { path: "api/package.json", role: "manifest", sha256: "cd".repeat(32) },
    { path: "test/cache.test.js", role: "test", sha256: "ef".repeat(32) },
  ];
  s.inventory.size = [
    { group: "file_class", name: "source", lines: 840, non_blank_lines: 702 },
    { group: "file_class", name: "test", lines: 310, non_blank_lines: 266 },
  ];
  finalize(s);
  return s;
}

/**
 * truncatedArtifact is a Check whose tool printed output it could not read:
 * the raw stdout is kept as an artifact and cut at its size limit, after
 * redaction (checks/tool_output.ts and finalize). The real limit is 1 MiB; the
 * fixture lowers it so that the golden folder stays small.
 */
export function truncatedArtifact(): Set {
  const s = minimal();
  const check = "repository.dockerfile";
  const stdout = Buffer.from(
    Array.from(
      { length: 120 },
      (_, i) => `Dockerfile:${String(i + 1)} DL3008 warning, pin versions\n`,
    ).join(""),
  );
  const res = unreadableResult(
    { status: StatusCompleted },
    check,
    "C-0001",
    "hadolint",
    "hadolint-1",
    { stdout, stderr: Buffer.from("hadolint: internal error\n") },
    "it is not valid JSON",
  );
  const e = execution("e2", check, "C-0001", {
    status: res.status,
    reason_code: res.reasonCode === "" ? null : (res.reasonCode ?? null),
    reason: res.reason ?? null,
  });
  s.checks.push(e);
  s.selection.effective_checks = [check, "syntax.parse"];
  (res.artifacts ?? []).forEach((a0, i) => {
    const a = newArtifact({
      ...a0,
      id: `e2-a${String(i + 1)}`,
      check_id: check,
      maxBytes: 1024,
    });
    s.artifacts.push(a);
    e.artifact_ids.push(a.id);
  });
  finalize(s);
  return s;
}

/**
 * redacted is a Report in which the secret scan completed and redaction
 * replaced a secret in a Finding, its evidence and an artifact
 * (engine/redaction.ts). The key is made up.
 */
export function redacted(): Set {
  const secret = "sk_prod_4eC39HqLyjWDarjtT1zdp7dc";
  const s = minimal();
  s.run.command = "test";
  s.checks.push(
    execution("e2", "security.secrets", "C-0001"),
    execution("e3", "tests.existing", "C-0002"),
  );
  s.selection.effective_checks = [
    "security.secrets",
    "syntax.parse",
    "tests.existing",
  ];
  const fails = findingOf(
    "tests.existing",
    "e3",
    "C-0002",
    "test-failed",
    "test/pay.test.js",
    "Test fails: charges the card",
    true,
  );
  fails.message = `The test "charges the card" fails: 401 for key ${secret}`;
  fails.evidence = [
    {
      kind: "tool_output",
      text: `POST https://pay.example.invalid/v1/charges\nAuthorization: Bearer ${secret}\n401 Unauthorized`,
      origin: "mocha",
      trust: TrustUntrusted,
      original_size: null,
      artifact_id: null,
    },
  ];
  const leak = findingOf(
    "security.secrets",
    "e2",
    "C-0001",
    "stripe-access-token",
    ".env.example",
    "A secret in .env.example",
    false,
  );
  leak.kind = KindSuspicion;
  leak.severity = SeverityWarning;
  leak.confidence = ConfidenceSuspected;
  s.findings = [fails, leak];
  s.artifacts = [
    newArtifact({
      id: "a1",
      path: "artifacts/tests.existing/C-0002/npm-test.log",
      media_type: "text/plain; charset=utf-8",
      check_id: "tests.existing",
      content: Buffer.from(
        `> demo@1.0.0 test\n> mocha\n\nSTRIPE_KEY=${secret}\n  1 failing\n`,
      ),
    }),
  ];
  const redactor = new Redactor();
  redactor.addFrom("gitleaks (security.secrets)", secret);
  const count = redactor.apply(s);
  s.report_completeness.redaction = redactionOutcome(
    { seen: true, status: StatusCompleted, reason: "", unread: 0 },
    "",
    count,
  );
  finalize(s);
  return s;
}
