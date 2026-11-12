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
  type ESLintGroup,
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

// A package of 6,000 files, half of them Test code. The helper tells Test code
// from Source code by a lookup, and not by giving ESLint a pattern per file:
// ESLint matches each file against every pattern of a config object that has a
// `files` scope, which cost seconds at this size. The test cannot read the
// time of that step alone, so it compares two runs of the helper over the same
// files: one whose groups are scoped to Test code and to Source code, and one
// whose groups have no scope. The first must cost about as much as the second;
// with a pattern per file it cost four times as much. The bound is a generous
// multiple of that ratio, because the machine may be busy.
test("the helper tells 6,000 files of Test code and Source code apart without a pattern per file and still scopes each rule group to its class", (t) => {
  const count = 3000;
  const files: Record<string, string> = {
    "package.json":
      '{"name":"x","version":"1.0.0","devDependencies":{"mocha":"11.0.0"}}',
  };
  for (let i = 0; i < count; i++) {
    const folder = `d${String(i % 50)}`;
    // Each file has an unused name and an undefined one.
    const body = `'use strict';\nconst unused = 1;\nmodule.exports = missing${String(i)};\n`;
    files[`src/${folder}/f${String(i)}.js`] = body;
    files[`test/${folder}/f${String(i)}.test.js`] = body;
  }
  const input = typesInput(t, files);
  const scoped: ESLintGroup[] = [
    { checkID: "x.tests", testOnly: true, rules: [{ name: "no-undef" }] },
    {
      checkID: "x.source",
      sourceOnly: true,
      rules: [{ name: "no-unused-vars" }],
    },
  ];
  const unscoped: ESLintGroup[] = [
    { checkID: "x.tests", rules: [{ name: "no-undef" }] },
    { checkID: "x.source", rules: [{ name: "no-unused-vars" }] },
  ];
  const spent = (groups: ESLintGroup[]) => {
    const h = eslintHelperInput(input, groups, toolsetModules());
    h.root = packageFolder(input);
    const began = performance.now();
    const answer = runHelper(
      t,
      "eslint-run.js",
      marshalAny(eslintHelperDocument(h)),
    );
    const ms = performance.now() - began;
    assert.equal(answer.status, 0, answer.stderr);
    return { ms, output: decodeESLintOutput(answer.stdout), h };
  };

  const baseline = spent(unscoped);
  const run = spent(scoped);

  assert.equal(run.h.testFiles.length, count, "the Test code of the package");
  assert.equal(
    run.h.sourceFiles.length,
    count,
    "the Source code of the package",
  );
  // Each class got its own group's rule and no other.
  const rulesByClass = new Map<string, Set<string>>();
  for (const f of run.output.results) {
    const cls = f.path.startsWith("test/") ? "test" : "source";
    const rules = rulesByClass.get(cls) ?? new Set<string>();
    for (const m of f.messages) rules.add(m.rule_id);
    rulesByClass.set(cls, rules);
  }
  assert.deepEqual(
    [...(rulesByClass.get("test") ?? [])],
    ["no-undef"],
    "the Test code gets the rule that is scoped to Test code",
  );
  assert.deepEqual(
    [...(rulesByClass.get("source") ?? [])],
    ["no-unused-vars"],
    "the Source code gets the rule that is scoped to Source code",
  );
  assert.equal(run.output.results.length, 2 * count, "a finding in each file");
  assert.ok(
    run.ms < 2.5 * baseline.ms,
    `scoped groups took ${String(Math.round(run.ms))} ms next to ${String(Math.round(baseline.ms))} ms without scopes`,
  );
});
