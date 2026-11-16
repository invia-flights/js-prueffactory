import { finalize } from "../finalize.ts";
import {
  Applicable,
  type Set,
  StatusBlocked,
  StatusNotStarted,
  type TestCase,
  TestFailed,
  TestNeverRun,
  TestPassed,
  TrustUntrusted,
} from "../types.ts";
import {
  newExecution,
  newLimitation,
  newMetric,
  newService,
  newTestCase,
} from "../zero.ts";
import { finding } from "./findings.testutil.ts";
import { minimal, SHA } from "./sample.testutil.ts";
import {
  cancelled,
  fast,
  partial,
  redacted,
  services,
  truncatedArtifact,
} from "./states.testutil.ts";

/**
 * golden returns the fixed result sets behind the test mode golden files, by
 * name. Each call builds new sets, finalized and valid.
 */
export function golden(): Record<string, Set> {
  return {
    clean: minimal(),
    hostile: hostileAsTheEngineWritesIt(),
    large: large(),
    cancelled: cancelled(),
    partial: partial(),
    fast: fast(),
    services: services(),
    "truncated-artifact": truncatedArtifact(),
    redacted: redacted(),
  };
}

/**
 * hostileAsTheEngineWritesIt is hostile with the reason a deselected Check
 * has in a real Run (execution.ts deselectedResult). hostile itself keeps
 * the execution without one, because the redaction oracle recorded from the
 * Go build (internal/redact/testdata/go-oracle.json) is made from exactly
 * that set and is not edited by hand.
 */
function hostileAsTheEngineWritesIt(): Set {
  const s = hostile();
  for (const e of s.checks) {
    if (
      !e.selected &&
      e.status === StatusNotStarted &&
      e.reason_code === null
    ) {
      e.reason_code = "deselected";
      e.reason = "left out by --only or --exclude";
    }
  }
  // The Selection names every Check that has an execution (spec 22, ticket 03).
  s.selection.effective_checks = ["syntax.parse", "tests.existing"];
  withProjectNames(s);
  finalize(s);
  return s;
}

/**
 * withProjectNames fills the fields that hold a path or a name of the project
 * (and the fields a Check of this build fills with text of the project) that
 * hostile leaves empty: the golden Report of the hostile project then shows a
 * string of the project in every kind of field. hostile itself stays as it is
 * because of the redaction oracle (see hostileAsTheEngineWritesIt).
 */
function withProjectNames(s: Set): void {
  s.source.changed_paths = ["src/changed `x`.js"];
  s.source.excluded_paths = ["vendor/skipped|file.js"];
  const pkg = s.contexts[1];
  if (pkg === undefined) {
    throw new Error("resultsettest: the minimal set has no package Context");
  }
  pkg.path = "packages/api|one";
  pkg.node = {
    version: "22",
    source: "nvmrc",
    image: "node:22-bookworm",
    image_digest: "sha256:" + SHA,
    variant: "debian",
    not_checked_versions: ["18 (engines of `packages/api|one`)"],
  };
  s.services = [
    newService({
      family: "postgres",
      compose_service: "db|primary",
      declared_image: "postgres:17 `pinned`",
      compose_file: "docker/compose|base.yaml",
      other_compose_files: ["docker/compose|other.yaml"],
      status: "not_started",
      reason: "no test suite ran in this Run, so the Service was not needed",
    }),
  ];
  const e2 = s.checks[1];
  if (e2 !== undefined) {
    e2.command = ["node", "--check", "src/a|b.js"];
  }
  const gate = s.findings[0];
  if (gate !== undefined) {
    gate.rule_id = "rule|of the project";
    gate.suite = "test:unit|slow";
    const primary = gate.locations[0];
    if (primary !== undefined) {
      primary.snippet = { start_line: 3, text: "const a = `x`; // " + awkward };
    }
    gate.reproduction = {
      rerun_command: [
        "js-prueffactory",
        "test",
        "/work/demo",
        "--only",
        "syntax.parse",
      ],
      test: {
        runner: "mocha",
        file: "test/a|three.js",
        full_title: "a three | fails `x`",
        native_command: [
          "npx",
          "mocha",
          "--fgrep",
          "a three | fails `x`",
          "test/a|three.js",
        ],
        native_command_scope: "test",
      },
      verified_by: ["syntax.parse"],
    };
  }
  for (const t of s.test_cases) {
    if (t.full_title === "a three | fails") {
      t.suite = "test:unit|slow";
      t.full_title = "a three | fails `x`";
    }
  }
  s.inventory.test_suites = [
    {
      context_id: "C-0002",
      suite: "test:unit|slow",
      found: 4,
      run: 3,
      passed: 2,
      failed: 1,
      skipped: 0,
      todo: 0,
      focused: 0,
      never_run: 1,
    },
  ];
  s.inventory.test_files = [
    {
      context_id: "C-0002",
      suite: "test:unit|slow",
      file: "test/a|three.js",
      found: 4,
      passed: 2,
      passed_focused: 0,
    },
  ];
  s.inventory.file_hashes = [
    { path: "package|x.json", role: "config", sha256: SHA },
  ];
  s.inventory.size = [
    { group: "extension", name: ".j|s", lines: 10, non_blank_lines: 8 },
  ];
  s.report_completeness.redaction.env_names_left_readable = ["API|KEY"];
}

/** awkward is project and tool text that is as awkward as it gets. */
export const awkward =
  "line1\r\nline2\ttabbed | pipe <script>alert(1)</script> ``` fence ```` \u0007bell \u{1F600}\n" +
  "# not a heading\n- not a list\n[link](http://example.invalid)";

export function stackTrace(frames: number): string {
  let out = "Error: boom\n";
  for (let i = 0; i < frames; i++) {
    out += `    at fn${String(i)} (/app/src/f${String(i)}.js:${String(i + 1)}:1)\n`;
  }
  return out;
}

/**
 * hostile is a set whose project and tool text is as awkward as it gets, with
 * cut evidence, passed, failed and never-run test cases, a blocked and a
 * deselected execution and a Limitation.
 */
export function hostile(): Set {
  const s = minimal();
  s.checks.push(
    newExecution({
      id: "e2",
      check_id: "tests.existing",
      family: "tests",
      context_id: "C-0002",
      selected: true,
      applicability: Applicable,
      status: StatusBlocked,
      reason_code: "missing_registry_credentials",
      reason: "registry said 401 " + awkward,
    }),
    newExecution({
      id: "e3",
      check_id: "quality.size",
      family: "quality",
      context_id: "C-0001",
      selected: false,
      applicability: Applicable,
      status: StatusNotStarted,
    }),
  );
  s.selection.deselected_checks = ["quality.size"];

  const gate = finding("src/a|b.js", "Title with | pipe and <b>html</b>", true);
  gate.message = awkward;
  gate.expected = awkward;
  gate.actual = "`tick` and ``double`` and\ttab";
  gate.evidence = [
    {
      kind: "tool_output",
      text: awkward,
      origin: "node --check",
      trust: TrustUntrusted,
      original_size: null,
      artifact_id: null,
    },
    {
      kind: "tool_output",
      text: "0123456789abcdef".repeat(600),
      origin: "node --check",
      trust: TrustUntrusted,
      original_size: null,
      artifact_id: null,
    },
    {
      kind: "stack_trace",
      text: stackTrace(40),
      origin: "mocha",
      trust: TrustUntrusted,
      original_size: null,
      artifact_id: null,
    },
  ];
  const note = finding("test/fixtures/bad.js", "Note in test data", false);
  note.in_test_data = true;
  note.evidence = [
    {
      kind: "tool_output",
      text: "\u{1F600}".repeat(1500),
      origin: "node --check",
      trust: TrustUntrusted,
      original_size: null,
      artifact_id: null,
    },
  ];
  s.findings = [gate, note];

  const passed = (title: string): TestCase =>
    newTestCase({
      id: "p-" + title,
      execution_id: "E-0001",
      file: "test/a.js",
      suite: "scripts.test",
      full_title: title,
      suite_path: ["a"],
      outcome: TestPassed,
      attempts: [{ outcome: TestPassed, duration_ms: 4, error: null }],
    });
  s.test_cases = [
    passed("a one"),
    passed("a two"),
    newTestCase({
      id: "f",
      execution_id: "E-0001",
      file: "test/a.js",
      suite: "scripts.test",
      full_title: "a three | fails",
      suite_path: ["a"],
      outcome: TestFailed,
      attempts: [
        {
          outcome: TestFailed,
          duration_ms: 9,
          error: "AssertionError\n" + awkward,
        },
      ],
    }),
    newTestCase({
      id: "n",
      execution_id: "E-0001",
      file: "test/b.js",
      suite: "scripts.test",
      full_title: "b never ran",
      suite_path: ["b"],
      outcome: TestNeverRun,
      never_run_reason: "a root hook failed",
      attempts: [],
    }),
  ];
  s.limitations = [
    {
      reason_code: "build_output_skipped",
      message: "3 files skipped " + awkward,
      check_id: "syntax.parse",
      path: "dist",
    },
  ];
  s.metrics = [
    newMetric({
      id: "m",
      check_id: "syntax.parse",
      context_id: "C-0002",
      name: "files checked",
      value: 7,
      unit: "files",
    }),
  ];
  s.inventory.moved_test_files = [
    {
      context_id: "C-0002",
      path: "src/a|b.spec.js",
      suite: "test:unit",
      kind: "spec",
    },
    {
      context_id: "C-0002",
      path: "src/setup `x`.js",
      suite: "test:unit",
      kind: "require",
    },
  ];
  finalize(s);
  return s;
}

/**
 * large has more Findings of one Check than report.md shows in full, and the
 * Check cut its Findings at its cap: the Limitation findings_cut is in the
 * set and all_findings_included is false (spec 20, finding M2).
 */
export function large(): Set {
  const s = minimal();
  for (let i = 0; i < 53; i++) {
    s.findings.push(
      finding(
        `src/file${String(i).padStart(3, "0")}.js`,
        `Problem ${String(i)}`,
        i < 2,
      ),
    );
  }
  s.limitations.push(
    newLimitation({
      reason_code: "findings_cut",
      check_id: "syntax.parse",
      message:
        "The Report keeps the first 53 Findings of this Check; 40 more were found and are left out.",
    }),
  );
  s.report_completeness.all_findings_included = false;
  finalize(s);
  return s;
}
