// What the combined ESLint run (js/eslint-run.js, with the toolset's own ESLint
// at the pinned version, no Docker) reads from ESLint's answer: the values of
// the measuring rules, which a function's name cannot set, the names that a
// `global` comment declares, and the class members that count as functions.
// Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import "./all.ts";
import { runESLint } from "./eslint_toolset.testutil.ts";
import {
  lintCorrectnessID,
  interpretLintCorrectness,
} from "./lint_correctness.ts";
import {
  interpretQualityMetrics,
  qualityMetricsID,
} from "./quality_metrics.ts";
import type { Result } from "./input.ts";
import { metricOf, typesInput } from "./types.testutil.ts";

const pkg = '{"name":"x","version":"1.0.0"}';

/** measuresOf runs the metrics group over one Source code file. */
function measuresOf(t: TestContext, source: string) {
  const input = typesInput(t, { "package.json": pkg, "src/a.js": source });
  const run = runESLint(t, input, [qualityMetricsID]);
  return { input, run, measures: run.output.measures };
}

/** undefinedHits is the name each no-undef Finding is about, with its file. */
function undefinedHits(res: Result): [string | undefined, string][] {
  const tail = "' is not defined.";
  return (res.findings ?? []).map((f) => {
    const from = f.message.indexOf("'");
    const to = f.message.lastIndexOf(tail);
    assert.ok(from >= 0 && to > from, f.message);
    return [f.locations[0]?.path, f.message.slice(from + 1, to)];
  });
}

/** valuesOf is the kind and value of every measure, in the order of the helper. */
function valuesOf(measures: { kind: string; value: number }[]) {
  return measures.map((m) => [m.kind, m.value]);
}

test("a method named like ESLint's message about complexity keeps its real complexity of 1", (t) => {
  const { run, measures } = measuresOf(
    t,
    "'use strict';\nmodule.exports = {\n  'x has a complexity of 9.'() { return 1; },\n};\n",
  );

  assert.deepEqual(
    valuesOf(measures).filter(([kind]) => kind === "cyclomatic"),
    [["cyclomatic", 1]],
  );
  assert.equal(run.output.measures_unreadable, 0);
});

test("a method named like ESLint's message about length keeps its real length", (t) => {
  const { run, measures } = measuresOf(
    t,
    "'use strict';\nmodule.exports = {\n  'x has too many lines (500).'() {\n    return 1;\n  },\n};\n",
  );

  assert.deepEqual(
    valuesOf(measures).filter(([kind]) => kind === "length"),
    [["length", 3]],
  );
  assert.equal(run.output.measures_unreadable, 0);
});

test("names with quotes, line breaks, the fixed tail itself and 10,000 characters never change a value", (t) => {
  const names = [
    'it\'s a "quote"',
    "line\nbreak",
    "back\\slash",
    " has a complexity of 9. Maximum allowed is 0.",
    " has too many lines (500). Maximum allowed is 0.",
    "a".repeat(10_000),
    " has a complexity of 7.".repeat(500),
    "1".repeat(10_000),
  ];
  const source =
    "'use strict';\nmodule.exports = {\n" +
    names
      .map((n, i) => `  [${JSON.stringify(n)}]() { return ${String(i)}; },\n`)
      .join("") +
    "};\n";
  // A computed key gives a name-less method; the same names as plain keys give
  // the quoted name in the message.
  const quoted =
    "'use strict';\nmodule.exports = {\n" +
    names
      .map((n, i) => `  ${JSON.stringify(n)}() { return ${String(i)}; },\n`)
      .join("") +
    "};\n";

  for (const text of [source, quoted]) {
    const { run, measures } = measuresOf(t, text);

    assert.deepEqual(
      valuesOf(measures).filter(([kind]) => kind === "cyclomatic"),
      names.map(() => ["cyclomatic", 1]),
    );
    assert.deepEqual(
      valuesOf(measures).filter(([kind]) => kind === "length"),
      names.map(() => ["length", 1]),
    );
    assert.equal(run.output.measures_unreadable, 0);
  }
});

test("a global comment declares the name for lint.correctness and the other undefined names stay", (t) => {
  const input = typesInput(t, {
    "package.json": pkg,
    "src/a.js":
      "'use strict';\n/* global jQuery */\nmodule.exports = [jQuery, window];\n",
  });

  const run = runESLint(t, input, [lintCorrectnessID]);
  const res = interpretLintCorrectness(input, run);

  assert.deepEqual(undefinedHits(res), [["src/a.js", "window"]]);
  assert.deepEqual(
    (res.findings ?? []).map((f) => f.rule_id),
    ["no-undef"],
  );
});

test("a globals comment with several names and values covers each of them, and a name set off stays undefined", (t) => {
  const input = typesInput(t, {
    "package.json": pkg,
    "src/a.js":
      "'use strict';\n/* globals a, b:writable, c : readonly, d:off -- why */\nmodule.exports = [a, b, c, d, e];\n",
  });

  const run = runESLint(t, input, [lintCorrectnessID]);
  const res = interpretLintCorrectness(input, run);

  assert.deepEqual(undefinedHits(res), [
    ["src/a.js", "d"],
    ["src/a.js", "e"],
  ]);
});

test("a global comment declares names for its own file only, and a line comment or a string declares nothing", (t) => {
  const input = typesInput(t, {
    "package.json": pkg,
    "src/a.js":
      "'use strict';\n/* global jQuery */\nmodule.exports = jQuery;\n",
    "src/b.js": "'use strict';\nmodule.exports = jQuery;\n",
    "src/c.js":
      "'use strict';\n// global jQuery\nconst s = '/* global jQuery */';\nmodule.exports = [jQuery, s];\n",
  });

  const run = runESLint(t, input, [lintCorrectnessID]);
  const res = interpretLintCorrectness(input, run);

  assert.deepEqual(undefinedHits(res), [
    ["src/b.js", "jQuery"],
    ["src/c.js", "jQuery"],
  ]);
});

test("disable comments hide nothing from lint.correctness", (t) => {
  const input = typesInput(t, {
    "package.json": pkg,
    "src/a.js":
      "'use strict';\n// eslint-disable-next-line no-undef\nmodule.exports = [first];\n",
    "src/b.js":
      "'use strict';\n/* eslint no-undef: \"off\" */\nmodule.exports = [second];\n",
    "src/c.js":
      "'use strict';\n/* eslint-disable */\nmodule.exports = [third];\n",
  });

  const run = runESLint(t, input, [lintCorrectnessID]);
  const res = interpretLintCorrectness(input, run);

  assert.deepEqual(undefinedHits(res), [
    ["src/a.js", "first"],
    ["src/b.js", "second"],
    ["src/c.js", "third"],
  ]);
});

test("the declaration comment adds no finding of its own and no note to the run", (t) => {
  const input = typesInput(t, {
    "package.json": pkg,
    "src/a.js":
      "'use strict';\n/* global jQuery */\nmodule.exports = jQuery;\n",
  });

  const run = runESLint(t, input, [lintCorrectnessID]);

  assert.deepEqual(run.output.results, []);
  assert.equal(run.output.dropped_messages, 0);
});

test("a class field initializer or a static block counts as a function only when it branches", (t) => {
  const fields = Array.from(
    { length: 20 },
    (_, i) => `  f${String(i)} = ${String(i)};\n`,
  ).join("");
  const { input, run } = measuresOf(
    t,
    "'use strict';\nclass A {\n" +
      fields +
      "  g = process.env.G ? 1 : 2;\n" +
      "  static {\n    for (const k of [1, 2]) A[k] = k;\n  }\n}\nmodule.exports = A;\n",
  );

  const res = interpretQualityMetrics(input, run);

  // The field with the conditional and the static block with the loop; the 20
  // plain initializers are no functions.
  assert.equal(metricOf(res, "functions")?.value, 2);
  assert.deepEqual(
    run.output.measures
      .filter((m) => m.kind === "cyclomatic")
      .map((m) => m.value),
    [2, 2],
  );
});
