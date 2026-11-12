// The depth guard of the other Checks (spec 15, P1) leaves artifacts.structured
// alone: a file that nests deeper than 1,000 levels still parses, and the
// parser's limit of 10,000 levels and its text are Go's.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { projectContext, runCheck, tree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { brackets } from "../testkit/nesting.testutil.ts";

function runStructured(
  t: TestContext,
  files: Record<string, string>,
): Promise<Result> {
  const proj = tree(t, files);
  return runCheck(
    "artifacts.structured",
    new Input({
      project: proj,
      context: projectContext(proj),
      originalPath: proj.root,
      snapshotDir: proj.root,
    }),
  );
}

/** evidenceOf maps the path of every Finding to the parser's text. */
function evidenceOf(res: Result): Record<string, string | undefined> {
  return Object.fromEntries(
    (res.findings ?? []).map((f) => [
      f.locations[0]?.path ?? "",
      f.evidence[0]?.text,
    ]),
  );
}

test("deeply nested files that parse are no Finding, up to the parser's limit", async (t) => {
  const res = await runStructured(t, {
    "data/five-thousand.yaml": brackets(5000) + "\n",
    "data/five-thousand.json": brackets(5000),
    "data/limit.yaml": brackets(10000) + "\n",
    "data/limit.json": brackets(10000),
  });

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(evidenceOf(res), {});
  assert.equal(
    (res.limitations ?? []).some((l) => l.reason_code === "document_too_deep"),
    false,
  );
});

test("a file of 10,001 levels gets the parser's own error", async (t) => {
  const res = await runStructured(t, {
    "data/deep.yaml": brackets(10001) + "\n",
    "data/deep.json": brackets(10001),
  });

  const text = evidenceOf(res);
  assert.equal(text["data/deep.yaml"], "exceeded max depth of 10000");
  assert.match(text["data/deep.json"] ?? "", /exceeded max depth/);
});

test("a deep file with a real syntax error gets its syntax Finding", async (t) => {
  const res = await runStructured(t, {
    "data/deep.yaml": "[".repeat(5000) + "]".repeat(4999) + "\n",
    "data/deep.json": "[".repeat(5000) + "]".repeat(4999),
  });

  const text = evidenceOf(res);
  for (const path of ["data/deep.yaml", "data/deep.json"]) {
    assert.ok(path in text, `no Finding for ${path}`);
    assert.doesNotMatch(text[path] ?? "", /max depth/, path);
  }
  for (const f of res.findings ?? []) {
    assert.equal(f.gate, true, f.locations[0]?.path);
  }
});
