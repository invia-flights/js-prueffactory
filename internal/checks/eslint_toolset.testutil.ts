// The combined ESLint run on the host, for the toolset test group
// (`npm run test:toolset`): the helper js/eslint-run.js against the toolset's
// own packages, no Docker.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { marshalAny } from "../gocompat/marshal_any.ts";
import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";
import {
  configHash,
  decodeESLintOutput,
  type ESLintRun,
  eslintGroups,
} from "./eslint_exec.ts";
import {
  eslintHelperDocument,
  eslintHelperInput,
  packageFolder,
} from "./eslint_run.ts";
import type { Input } from "./input.ts";

/**
 * runESLint runs the helper for the groups of the Checks over the package of
 * the Input and reads its answer as the Run does. The helper's input is the
 * one the Run builds, with the folders of the toolset install in place of the
 * ones of the container.
 */
export function runESLint(
  t: TestContext,
  input: Input,
  checkIDs: string[],
): ESLintRun {
  const groups = checkIDs.map((id) => {
    const g = eslintGroups.get(id);
    assert.ok(g, `${id} has no rule group`);
    return g;
  });
  const helperInput = eslintHelperInput(input, groups, toolsetModules());
  helperInput.root = packageFolder(input);
  const answer = runHelper(
    t,
    "eslint-run.js",
    marshalAny(eslintHelperDocument(helperInput)),
  );
  assert.equal(answer.status, 0, answer.stderr);
  const output = decodeESLintOutput(answer.stdout);
  return {
    output,
    configSHA256: configHash(output.config),
    exitCode: output.exit_code,
    command: output.command,
    oversized: helperInput.oversized,
  };
}
