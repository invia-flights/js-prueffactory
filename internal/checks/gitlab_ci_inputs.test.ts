// The helpers of repository.gitlab-ci for `spec: inputs` (spec 18, P5).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  hasInput,
  holdsInput,
  inputsProblem,
  valueAt,
} from "./gitlab_ci_inputs.ts";
import { readCIDoc } from "./gitlab_ci_yaml.ts";

const read = (text: string): ReturnType<typeof readCIDoc> =>
  readCIDoc(Buffer.from(text));

test("only a string with $[[ holds an input", () => {
  assert.equal(holdsInput("a $[[ inputs.x ]] b"), true);
  assert.equal(holdsInput("$["), false);
  assert.equal(holdsInput(5n), false);
  assert.equal(holdsInput(undefined), false);
});

test("valueAt follows escaped tokens through mappings and lists", () => {
  const { value } = read("a/b:\n  - x\n  - {'~': 1}\n");
  assert.equal(valueAt(value, "/a~1b/0"), "x");
  assert.equal(valueAt(value, "/a~1b/1/~0"), 1n);
  assert.equal(valueAt(value, ""), value);
  assert.equal(valueAt(value, "/a~1b/2"), undefined);
  assert.equal(valueAt(value, "/a~1b/01"), undefined);
  assert.equal(valueAt(value, "/a~1b/0/deeper"), undefined);
});

test("hasInput finds an input anywhere and ends on a deep document", () => {
  assert.equal(hasInput(read("a: [b, {c: '$[[ inputs.x ]]'}]\n").value), true);
  assert.equal(hasInput(read("a: [b, {c: d}]\n").value), false);
  assert.equal(hasInput(read("[]\n").value), false);
  const deep = "a: " + "[".repeat(5000) + "x" + "]".repeat(5000) + "\n";
  assert.equal(hasInput(read(deep).value), false);
});

test("inputsProblem judges only spec.inputs", () => {
  const problem = (text: string): string => inputsProblem(read(text).value);
  assert.equal(problem("spec:\n  inputs:\n    a: {}\n"), "");
  assert.equal(problem("spec: {}\n"), "");
  assert.equal(problem("spec: 5\n"), "");
  assert.equal(problem("[spec]\n"), "");
  assert.match(
    problem("spec:\n  inputs: [a]\n"),
    /spec\.inputs must be a mapping/,
  );
  assert.match(problem("spec:\n  inputs:\n"), /spec\.inputs must be a mapping/);
});
