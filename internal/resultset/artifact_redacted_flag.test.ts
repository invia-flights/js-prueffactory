// artifacts[].redacted follows the content (spec 22, finding M6): true when
// the artifact's content holds a value that redaction replaced, wherever the
// replacement happened. The full-text Evidence artifacts and the passed-tests
// artifacts are built after redaction, from text that was redacted before.
//
// How the tool tells a replaced value from the project's own word
// "[REDACTED]": the Redactor notes every field in which it replaced a value
// and the builders of those artifacts ask for the note. The placeholder text
// alone is never the evidence.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Redactor } from "../redact/redact.ts";
import { finalize } from "./finalize.ts";
import { evidence, handMade, testCase } from "./helpers.testutil.ts";
import { type Artifact, type Set, TestPassed } from "./types.ts";
import { newArtifact } from "./zero.ts";

// Made up, like every secret of this repository.
const secret = "sk_prod_Zq81xLw3Tn5RbV7mKd29";

const bytes = (a: Artifact): string =>
  Buffer.from(a.content ?? []).toString("utf8");

const long = (middle: string): string =>
  "line of tool output\n".repeat(400) + middle + "\n" + "tail\n".repeat(400);

function withEvidence(s: Set, text: string): Set {
  const f = s.findings.find((x) => x.id === "k1");
  assert.ok(f);
  f.evidence = [evidence("tool_output", text)];
  return s;
}

/** redactedThenFinalized does what a Run does: redact the set, then finalize it. */
function redactedThenFinalized(s: Set): Set {
  const r = new Redactor();
  r.add(secret);
  s.report_completeness.redaction.count = r.apply(s);
  finalize(s);
  return s;
}

const fullText = (s: Set): Artifact[] =>
  s.artifacts.filter((a) => a.path.startsWith("artifacts/evidence/"));
const passedTests = (s: Set): Artifact[] =>
  s.artifacts.filter((a) => a.path.startsWith("artifacts/tests/"));

test("a full-text Evidence artifact that holds a replaced value says redacted: true", () => {
  const s = redactedThenFinalized(
    withEvidence(handMade(), long(`token ${secret}`)),
  );
  const [a, ...rest] = fullText(s);
  assert.ok(a);
  assert.equal(rest.length, 0);
  assert.ok(bytes(a).includes("[REDACTED]"));
  assert.ok(!bytes(a).includes(secret));
  assert.equal(a.redacted, true);
});

test("a passed-tests artifact whose test title held the secret says redacted: true", () => {
  const s = handMade();
  s.test_cases = [
    testCase("test/a.js", `logs in with ${secret}`, TestPassed),
    testCase("test/b.js", "plain", TestPassed),
  ];
  redactedThenFinalized(s);
  const [a, ...rest] = passedTests(s);
  assert.ok(a);
  assert.equal(rest.length, 0);
  assert.ok(bytes(a).includes("[REDACTED]"));
  assert.ok(!bytes(a).includes(secret));
  assert.equal(a.redacted, true);
});

test("an artifact without a replaced value says redacted: false, also when the project writes [REDACTED] itself", () => {
  const s = withEvidence(
    handMade(),
    long("the log of the project says [REDACTED] here"),
  );
  s.test_cases = [testCase("test/a.js", "prints [REDACTED]", TestPassed)];
  redactedThenFinalized(s);
  const all = [...fullText(s), ...passedTests(s)];
  assert.equal(all.length, 2);
  for (const a of all) {
    assert.ok(bytes(a).includes("[REDACTED]"), a.path);
    assert.equal(a.redacted, false, a.path);
  }
});

test("a replaced value in a field the artifact does not hold does not set its flag", () => {
  const s = withEvidence(handMade(), long("nothing secret here"));
  const f = s.findings.find((x) => x.id === "k1");
  assert.ok(f);
  f.message = `uses ${secret}`;
  redactedThenFinalized(s);
  const [a] = fullText(s);
  assert.ok(a);
  assert.equal(a.redacted, false);
  assert.equal(s.report_completeness.redaction.count, 1);
});

test("the flags agree with the content and with report_completeness.redaction", () => {
  const s = withEvidence(handMade(), long(`token ${secret}`));
  s.test_cases = [
    testCase("test/a.js", `logs in with ${secret}`, TestPassed),
    testCase("test/b.js", "plain", TestPassed),
  ];
  s.artifacts.push(
    newArtifact({
      id: "raw-1",
      path: "artifacts/syntax.parse/C-0002/raw.txt",
      media_type: "text/plain; charset=utf-8",
      check_id: "syntax.parse",
      content: Buffer.from(`raw ${secret}`),
    }),
  );
  s.artifacts.push(
    newArtifact({
      id: "raw-2",
      path: "artifacts/syntax.parse/C-0002/clean.txt",
      media_type: "text/plain; charset=utf-8",
      check_id: "syntax.parse",
      content: Buffer.from("nothing to hide"),
    }),
  );
  redactedThenFinalized(s);
  assert.equal(s.artifacts.length, 4);
  const flagged = s.artifacts.filter((a) => a.redacted).length;
  const holding = s.artifacts.filter((a) =>
    bytes(a).includes("[REDACTED]"),
  ).length;
  assert.equal(flagged, 3);
  assert.equal(holding, 3);
  // The count is of replaced stretches: one in the Evidence text, one in the
  // test title, one in the raw file.
  assert.equal(s.report_completeness.redaction.count, 3);
});
