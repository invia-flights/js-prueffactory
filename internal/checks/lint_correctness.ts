// lint.correctness reports the hits of every non-deprecated ESLint core rule
// of type problem, with default options except lintCorrectnessOptions, minus
// lintCorrectnessExcluded. It reads the combined ESLint run, which ignores the
// project's configuration and its inline directives. Findings are warnings and
// never Gates (Go: lint_correctness.go). The interpretation of the run that
// the Checks on it share is in eslint_hits.ts.
import type { Input as ChecksInput } from "./input.ts";
import { marshalAny } from "../gocompat/marshal_any.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { newArtifact } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import { eslintApplicability } from "./eslint_run.ts";
import {
  type ESLintRun,
  eslintImages,
  eslintRunOf,
  registerESLintGroup,
} from "./eslint_exec.ts";
import { eslintHitsResult } from "./eslint_hits.ts";
import type { Result } from "./input.ts";

export const lintCorrectnessID = "lint.correctness";

/**
 * lintCorrectnessExcluded are the core rules of type problem that the Check
 * leaves out, with the reason for each. The list is recorded in the Report.
 */
export const lintCorrectnessExcluded = [
  // Awaiting in a loop is often the intended, sequential order.
  "no-await-in-loop",
  // Hoisted function declarations used before their definition are normal
  // JavaScript, and the rule's default options flag them.
  "no-use-before-define",
];

/**
 * lintCorrectnessOptions are the rules that run with options. A leading
 * underscore is the usual way to say that a value is unused on purpose, such
 * as the `_next` of an Express error handler, so no-unused-vars leaves those
 * names alone. The options are part of the generated config description and
 * so of the Benchmark fingerprint.
 */
export const lintCorrectnessOptions = new Map<string, unknown[]>([
  [
    "no-unused-vars",
    [
      new Map<string, unknown>([
        ["argsIgnorePattern", "^_"],
        ["varsIgnorePattern", "^_"],
        ["caughtErrorsIgnorePattern", "^_"],
        ["destructuredArrayIgnorePattern", "^_"],
      ]),
    ],
  ],
]);

export const lintCorrectness: Check = {
  applicability(_p, c) {
    return eslintApplicability(c);
  },

  /** images tells the engine which image run will use. */
  images(c) {
    return eslintImages(c);
  },

  /** usesToolset says that ESLint comes from the toolset volume. */
  usesToolset(c) {
    return eslintImages(c).length > 0;
  },

  async run(signal, input) {
    const r = await eslintRunOf(signal, input, lintCorrectnessID);
    if ("failed" in r) {
      return r.failed;
    }
    return interpretLintCorrectness(input, r.run);
  },
};

register(lintCorrectnessID, lintCorrectness);
registerESLintGroup({
  checkID: lintCorrectnessID,
  partialOnUnparsed: true,
  coreProblem: true,
  except: lintCorrectnessExcluded,
  coreOptions: lintCorrectnessOptions,
});

/**
 * interpretLintCorrectness turns the combined run into Findings, the rule list
 * and the config hash.
 */
export function interpretLintCorrectness(
  input: ChecksInput,
  run: ESLintRun,
): Result {
  const [res, rules] = eslintHitsResult(
    input,
    run,
    lintCorrectnessID,
    () => "warning",
  );
  res.artifacts = [
    ...(res.artifacts ?? []),
    newArtifact({
      id: "rules-" + input.context.id,
      path: `artifacts/${lintCorrectnessID}/${input.context.id}-rules.json`,
      media_type: "application/json",
      content: lintCorrectnessRuleList(input, run, rules),
    }),
  ];
  return res;
}

/** lintCorrectnessRuleList is the artifact that records which rules were on. */
function lintCorrectnessRuleList(
  input: ChecksInput,
  run: ESLintRun,
  rules: string[],
): Buffer {
  const doc = marshalAny(
    {
      check: lintCorrectnessID,
      context_id: input.context.id,
      eslint_version: run.output.version,
      rules: sortStrings([...rules]),
      excluded_rules: sortStrings([...lintCorrectnessExcluded]),
      config_sha256: run.configSHA256,
    },
    { indent: "  " },
  );
  return Buffer.from(doc + "\n");
}
