import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { finalize } from "./finalize.ts";
import { at, evidence, handMade } from "./helpers.testutil.ts";
import type { Set } from "./types.ts";
import { validate } from "./validate.ts";

// Spec 22, ticket 04 (finding M5): the rules about the Findings of a Report.
// Each case is one valid result set with exactly one thing broken. The Go
// build knew none of these rules, so no oracle entry states them and the
// messages are asserted here.

/** valid is a finalized set with three Findings, each with an Evidence item. */
function valid(): Set {
  const s = handMade();
  for (const f of s.findings) {
    f.evidence = [evidence("tool_output", `output of ${f.message}`)];
  }
  finalize(s);
  s.selection.effective_checks = ["syntax.parse"];
  return s;
}

test("the fixture of these cases is valid", () => {
  assert.deepEqual(validate(valid()), []);
});

describe("a location path is a relative project path", () => {
  const cases: [name: string, path: string, problem: string][] = [
    ["an absolute path", "/etc/passwd", "is absolute"],
    ["a path with a .. segment", "src/../../secret.js", "has a .. segment"],
    ["a path that is only ..", "..", "has a .. segment"],
    ["a path that starts with ..", "../outside.js", "has a .. segment"],
    ["a path that ends with ..", "src/..", "has a .. segment"],
    ["a path with a backslash", "src\\a.js", "has a backslash"],
    ["an empty path", "", "is empty"],
  ];
  for (const [name, path, problem] of cases) {
    test(name, () => {
      const s = valid();
      const f = at(s.findings, 2);
      at(f.locations, 0).path = path;
      assert.deepEqual(validate(s), [
        `finding ${f.id} locations[0].path ${JSON.stringify(path)} ${problem}`,
      ]);
    });
  }

  test("a related location is held to the same rule", () => {
    const s = valid();
    const f = at(s.findings, 0);
    f.locations.push({ ...at(f.locations, 0), role: "related", path: "/x" });
    assert.deepEqual(validate(s), [
      `finding ${f.id} locations[1].path "/x" is absolute`,
    ]);
  });

  test("a name that merely holds two dots is a valid path", () => {
    const s = valid();
    at(at(s.findings, 2).locations, 0).path = "src/..hidden/a..b.js";
    assert.deepEqual(validate(s), []);
  });
});

describe("an Evidence item says where it came from and what it is", () => {
  test("an empty origin", () => {
    const s = valid();
    const f = at(s.findings, 2);
    at(f.evidence, 0).origin = "";
    assert.deepEqual(validate(s), [
      `finding ${f.id} evidence[0].origin is empty`,
    ]);
  });

  test("a kind that is not an Evidence kind", () => {
    const s = valid();
    const f = at(s.findings, 0);
    (at(f.evidence, 0) as { kind: string }).kind = "stack";
    assert.deepEqual(validate(s), [
      `finding ${f.id} evidence[0].kind "stack" is not an Evidence kind`,
    ]);
  });
});

describe("Findings are in the documented order", () => {
  /** swapped puts the first two Findings in the other order with fresh IDs. */
  function swapped(): { s: Set; first: string; second: string } {
    const s = valid();
    const [a, b] = [at(s.findings, 0), at(s.findings, 1)];
    s.findings[0] = b;
    s.findings[1] = a;
    b.id = "F-0001";
    a.id = "F-0002";
    for (const e of s.checks) {
      e.finding_ids = s.findings
        .filter((f) => f.execution_id === e.id)
        .map((f) => f.id);
    }
    return { s, first: b.id, second: a.id };
  }

  test("two Findings in the wrong order", () => {
    const { s, first, second } = swapped();
    const problems = validate(s);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(
      problems[0] ?? "",
      new RegExp(`^finding ${second} comes after ${first} but sorts before it`),
    );
  });

  test("an ID out of the order of the list", () => {
    const s = valid();
    at(s.findings, 0).id = "F-0002";
    at(s.findings, 1).id = "F-0001";
    for (const e of s.checks) {
      e.finding_ids = s.findings
        .filter((f) => f.execution_id === e.id)
        .map((f) => f.id);
    }
    const problems = validate(s);
    assert.ok(
      problems.some((p) => p.includes(`finding number 1 has ID "F-0002"`)),
      problems.join("\n"),
    );
  });
});

describe("an artifact that Evidence names is in the list", () => {
  // The rule and its message are the Go build's (oracle case "unknown evidence
  // artifact and execution artifact"); the case is here so that all rules of
  // this ticket are in one place.
  test("a Finding names an artifact that is not listed", () => {
    const s = valid();
    const f = at(s.findings, 1);
    at(f.evidence, 0).artifact_id = "A-0404";
    assert.deepEqual(validate(s), [
      `finding ${f.id} evidence refers to unknown artifact "A-0404"`,
    ]);
  });
});
