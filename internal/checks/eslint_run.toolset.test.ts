// The combined ESLint run: js/eslint-run.js executed on the host with the
// toolset's own ESLint at the pinned version, no Docker. The answer goes
// through the same decoder the Run uses, and the Checks that read the run turn
// it into Findings. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { marshalAny } from "../gocompat/marshal_any.ts";
import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";
import { npmTool } from "../toolset/npmtools.ts";
import "./all.ts";
import { depsEnginesID, interpretDepsEngines } from "./deps_engines.ts";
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
import {
  interpretLintCorrectness,
  lintCorrectnessID,
} from "./lint_correctness.ts";
import { typesInput } from "./types.testutil.ts";

/**
 * runESLint runs the helper for the groups of the Checks over the package of
 * the Input and reads its answer as the Run does. The helper's input is the
 * one the Run builds, with the folders of the toolset install in place of the
 * ones of the container.
 */
function runESLint(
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

test("the helper lints a prepared package and the real decoder reads one finding and one clean file", (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "src/clean.js": "'use strict';\nmodule.exports = 1;\n",
    "src/dirty.js": "'use strict';\nmodule.exports = missingName + 1;\n",
  });

  const run = runESLint(t, input, [lintCorrectnessID]);

  assert.equal(
    run.output.version,
    npmTool("eslint")?.version,
    "the pinned ESLint",
  );
  const byPath = new Map(run.output.results.map((r) => [r.path, r.messages]));
  // A file without findings is not listed; the command line counts it.
  assert.deepEqual([...byPath.keys()], ["src/dirty.js"]);
  assert.equal(run.output.command.at(-1), "2 files");
  assert.deepEqual(
    (byPath.get("src/dirty.js") ?? []).map((m) => [m.rule_id, m.line, m.fatal]),
    [["no-undef", 2, false]],
  );
  assert.ok(
    (run.output.groups.get(lintCorrectnessID) ?? []).includes("no-undef"),
    "the group's rule list names the rule that fired",
  );

  const res = interpretLintCorrectness(input, run);
  assert.deepEqual(
    (res.findings ?? []).map((f) => [f.rule_id, f.locations[0]?.path]),
    [["no-undef", "src/dirty.js"]],
  );
});

test("deps.engines: a call that the configured Node version lacks becomes a warning with the rule ID and the place", (t) => {
  // process.features.typescript came with Node 24.12; the package says it
  // runs on 22.
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0","engines":{"node":"22"}}',
    "src/find.js":
      "'use strict';\nmodule.exports = process.features.typescript;\n",
  });

  const run = runESLint(t, input, [depsEnginesID]);
  const res = interpretDepsEngines(input, run);

  const hits = res.findings ?? [];
  assert.deepEqual(
    hits.map((h) => [
      h.rule_id,
      h.severity,
      h.locations[0]?.path,
      h.locations[0]?.start?.line,
    ]),
    [["n/no-unsupported-features/node-builtins", "warning", "src/find.js", 2]],
  );
  const [hit] = hits;
  assert.match(hit?.message ?? "", /process\.features\.typescript/);
  assert.match(hit?.message ?? "", /22\.23\.4/, "the version it is judged by");
});
