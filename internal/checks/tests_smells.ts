import type { Context } from "../discovery/discovery.ts";
import {
  parseNodeTestArgs,
  RunnerMocha,
  RunnerNodeTest,
  type Suite,
} from "../discovery/discovery.ts";
import {
  type Applicability,
  Applicable,
  StatusCompleted,
} from "../resultset/types.ts";
import { newLimitation } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import {
  type ESLintRun,
  eslintImages,
  eslintRunOf,
  registerESLintGroup,
} from "./eslint_exec.ts";
import { eslintTestApplicability } from "./eslint_run.ts";
import type { Input, Result } from "./input.ts";
import { eslintHitsResult } from "./lint_correctness.ts";
import {
  hasTestFileProbe,
  nodeTestFilesOf,
  probedTestFiles,
} from "./test_files_probe.ts";

export const testsSmellsID = "tests.smells";

/**
 * localPlugin is the plugin that the ESLint helper brings itself, and
 * noFocusedNodeTest its rule for a focused node:test test in a file of any
 * module format. eslint-plugin-mocha follows named imports of ES modules
 * only, and it does not read the option { only: true }.
 */
const localPlugin = "jspf";
export const noFocusedNodeTest = "jspf/no-focused-node-test";

// testsSmells reports test smells in Test code with eslint-plugin-mocha rules
// and one rule of the helper (a focused node:test test in a file of any module
// format) of the combined ESLint run. A committed .only is a Gate when it hides
// other tests and the other smells are warnings (Go: tests_smells.go).
export const testsSmells: Check = {
  applicability(_p, c) {
    return smellsApplicability(c);
  },

  images(c) {
    const [app] = smellsApplicability(c);
    if (app !== Applicable) {
      return [];
    }
    return eslintImages(c);
  },

  usesToolset(c) {
    return (testsSmells.images?.(c) ?? []).length > 0;
  },

  async run(signal, input) {
    // The Check waits for the test file probe, so input.context has the files
    // the runner loads as Test code. When there are still none, there is
    // nothing to examine, and the ESLint run is not started for it.
    const [app, reason] = eslintTestApplicability(input.context);
    if (app !== Applicable) {
      return {
        status: StatusCompleted,
        limitations: [
          newLimitation({
            reason_code: "no_test_code",
            check_id: testsSmellsID,
            message:
              "The package has no Test code to examine, not even among the files its test suites load: " +
              reason +
              ".",
          }),
        ],
      };
    }
    const r = await eslintRunOf(signal, input, testsSmellsID);
    if ("failed" in r) {
      return r.failed;
    }
    return interpretTestsSmells(input, r.run);
  },
};

register(testsSmellsID, testsSmells);
registerESLintGroup({
  checkID: testsSmellsID,
  plugins: ["mocha", localPlugin],
  testOnly: true,
  partialOnUnparsed: true,
  rules: [...mochaSmellRules(), { name: noFocusedNodeTest }],
  settings: () =>
    new Map<string, unknown>([
      ["mocha/additionalCustomNames", nodeTestNames()],
    ]),
});

/**
 * testsSmellsGate is the one smell that is a Gate: a focused test makes the
 * suite skip every other test and is not meant to be committed. A focused
 * node:test test is one only when the Suite's command has --test-only; see
 * focusHidesTests.
 */
export const testsSmellsGate = "mocha/no-exclusive-tests";

/**
 * nodeTestNames makes the plugin see the node:test API. Mocha's BDD interface
 * has describe and it, and test is added as a test-case name for global
 * calls. node:test files import their functions, and the plugin follows only
 * named imports of ES modules (the "require" interface), so those names are
 * added for them. Files that get them from require() are not covered by the
 * other rules; a focused test is found in them by the rule of the helper
 * (noFocusedNodeTest).
 */
export function nodeTestNames(): unknown[] {
  const name = (n: string, kind: string, iface: string): unknown =>
    new Map<string, unknown>([
      ["name", n],
      ["type", kind],
      ["interface", iface],
    ]);
  return [
    name("test", "testCase", "BDD"),
    name("test", "testCase", "require"),
    name("it", "testCase", "require"),
    name("describe", "suite", "require"),
    name("suite", "suite", "require"),
  ];
}

/** mochaSmellRules are the eslint-plugin-mocha rules of the Check. */
function mochaSmellRules(): { name: string }[] {
  return [
    "no-exclusive-tests",
    "no-pending-tests",
    "no-identical-title",
    "handle-done-callback",
    "no-done-twice",
    "no-async-and-done",
    "no-code-after-done",
    "no-return-and-done",
    "no-nested-tests",
    "no-async-suite",
    "no-async-in-sync-tests",
    "no-empty-title",
    "no-conditional-tests",
  ].map((name) => ({ name: "mocha/" + name }));
}

/**
 * ruleFocusedTestWithoutEffect is the rule of the warning for a focused test
 * in a file that only a node:test Suite loads, where the Suite's command has
 * no --test-only: the marker hides no other test.
 */
export const ruleFocusedTestWithoutEffect = "focused-test-without-effect";

export function interpretTestsSmells(input: Input, run: ESLintRun): Result {
  const found = new Set<string>();
  const hides = new Map<string, boolean>();
  const [res] = eslintHitsResult(
    input,
    run,
    testsSmellsID,
    (rule) => (rule === testsSmellsGate ? "error" : "warning"),
    (m, path, base) => {
      if (m.rule_id !== testsSmellsGate && m.rule_id !== noFocusedNodeTest) {
        return base;
      }
      // The Mocha rule and the node:test rule both find a focused test of an
      // ES module with named imports: it is one Finding.
      const at = `${path}:${String(m.line)}:${String(m.column)}`;
      if (found.has(at)) {
        return null;
      }
      found.add(at);
      let hiding = hides.get(path);
      if (hiding === undefined) {
        hiding = focusHidesTests(input, path);
        hides.set(path, hiding);
      }
      if (!hiding) {
        return {
          rule: ruleFocusedTestWithoutEffect,
          level: "warning",
          message:
            "A focused test, but the node:test Suite that loads this file runs without --test-only, so it still runs every test.",
        };
      }
      return {
        rule: testsSmellsGate,
        level: "error",
        message:
          m.rule_id === noFocusedNodeTest
            ? "Unexpected focused node:test test."
            : base.message,
      };
    },
  );
  return res;
}

/**
 * focusHidesTests says whether a focused test in the file makes its Suite
 * skip the other tests. A focused Mocha test always does. A focused node:test
 * test does only when the Suite's command has --test-only. A file is judged
 * by the Suites that load it: a file that a Mocha Suite loads, as the test
 * file probe found, counts as Mocha, and a file that no Suite is known to load
 * is judged by the Suites of the package. A package with no Suite at all keeps
 * the Gate.
 */
function focusHidesTests(input: Input, path: string): boolean {
  const pkg = input.context.package;
  const suites = pkg?.tests?.suites ?? [];
  if (pkg === null || suites.length === 0) {
    return true;
  }
  const mocha = new Set(
    suites.filter((s) => s.runner === RunnerMocha).map((s) => s.origin),
  );
  if (
    probedTestFiles(input.shared, input.context.id).some(
      (f) => f.path === path && mocha.has(f.suite),
    )
  ) {
    return true;
  }
  const nodeSuites = suites.filter((s) => s.runner === RunnerNodeTest);
  const loading = nodeSuites.filter((s) =>
    nodeTestFilesOf(pkg, s).some((f) => f.path === path),
  );
  if (loading.length > 0) {
    return loading.some(hasTestOnly);
  }
  if (mocha.size > 0) {
    return true;
  }
  return nodeSuites.some(hasTestOnly);
}

/** hasTestOnly says whether the command of a node:test Suite has --test-only. */
function hasTestOnly(s: Suite): boolean {
  return parseNodeTestArgs(s.args).some(
    (a) => !a.file && a.name === "test-only",
  );
}

/**
 * smellsApplicability is eslintTestApplicability, widened for the test file
 * probe: a package whose Mocha suites the probe asks may have Test code that
 * discovery cannot see, so it stays applicable and the run decides with the
 * classes the probe produced.
 */
export function smellsApplicability(c: Context): [Applicability, string] {
  const [app, reason] = eslintTestApplicability(c);
  if (app === Applicable || !hasTestFileProbe(c)) {
    return [app, reason];
  }
  for (const s of c.package?.tests?.suites ?? []) {
    if (s.runner === RunnerMocha) {
      return [Applicable, ""];
    }
  }
  return [app, reason];
}
