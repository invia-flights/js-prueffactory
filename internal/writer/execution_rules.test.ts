import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";

import { finalize } from "../resultset/finalize.ts";
import { finding } from "../resultset/resultsettest/findings.testutil.ts";
import { minimal } from "../resultset/resultsettest/sample.testutil.ts";
import { at } from "../resultset/helpers.testutil.ts";
import {
  NotApplicable,
  RunIncomplete,
  type Set,
  StatusNotStarted,
  StatusToolError,
} from "../resultset/types.ts";
import { validate as validateRules } from "../resultset/validate.ts";
import { newExecution } from "../resultset/zero.ts";
import { validate as validateSchema } from "../schema/schema.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { InvalidReportError, write } from "./writer.ts";

// Spec 22, ticket 03, finding M5: a Check or the engine that writes an
// inconsistent execution is found by the validator, and the Report never
// reaches the user as report.json. Each test builds one result set that breaks
// exactly one rule (Seam B), drives it through the writer and reads what the
// user finds in the folder: the problem, naming the field and the execution,
// and report.invalid.json instead of report.json (the CLI maps the error to
// exit code 3, see internal/cli/invalid_report.test.ts).

/**
 * rejected writes the set and returns the problems of the refusal that come
 * from the rules of the validator. The ones of the schema start with a JSON
 * Pointer and are tested below.
 */
function rejected(t: TestContext, s: Set): string[] {
  const dir = join(tempDir(t), "run");
  let error: unknown;
  try {
    write(dir, s, { json: true, markdown: true });
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof InvalidReportError, "the writer refuses the set");
  assert.deepEqual(readdirSync(dir), ["report.invalid.json"]);
  return error.problems.filter((p) => !p.startsWith("/"));
}

/**
 * twoChecks is minimal plus a completed tests.existing execution, E-0002, so
 * that a Run still examines something when E-0002 is not applicable or not
 * selected.
 */
function twoChecks(): Set {
  const s = minimal();
  s.checks.push(
    newExecution({
      ...at(s.checks, 0),
      id: "e2",
      check_id: "tests.existing",
      family: "tests",
    }),
  );
  s.selection.effective_checks = ["syntax.parse", "tests.existing"];
  return s;
}

/** deselect makes execution E-0002 of twoChecks a Check that --only left out. */
function deselect(s: Set, code: "deselected" | "internal_error"): void {
  const e = at(s.checks, 1);
  e.selected = false;
  e.status = StatusNotStarted;
  e.reason_code = code;
  e.reason = "left out by --only or --exclude";
  s.selection.effective_checks = ["syntax.parse"];
  s.selection.deselected_checks = ["tests.existing"];
  s.selection.is_standard_scope = false;
}

test("the unbroken base set is accepted", (t) => {
  const dir = join(tempDir(t), "run");
  write(dir, minimal(), { json: true, markdown: true });
  assert.deepEqual(readdirSync(dir).sort(), [
    "report.json",
    "report.md",
    "report.schema.json",
  ]);
});

describe("an execution that did not complete says why", () => {
  test("no reason code", (t) => {
    const s = minimal();
    const e = at(s.checks, 0);
    e.status = StatusToolError;
    e.reason = "node exited with 7";
    s.run.status = RunIncomplete;
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      'execution E-0001 has status "tool_error" but reason_code is null; an execution that did not complete has a reason_code',
    ]);
  });

  test("an empty reason", (t) => {
    const s = minimal();
    const e = at(s.checks, 0);
    e.status = StatusToolError;
    e.reason_code = "internal_error";
    e.reason = "";
    s.run.status = RunIncomplete;
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      'execution E-0001 has status "tool_error" but reason is empty; an execution that did not complete has a reason',
    ]);
  });

  test("no reason at all", (t) => {
    const s = minimal();
    const e = at(s.checks, 0);
    e.status = StatusToolError;
    e.reason_code = "internal_error";
    e.reason = null;
    s.run.status = RunIncomplete;
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      'execution E-0001 has status "tool_error" but reason is null; an execution that did not complete has a reason',
    ]);
  });

  test("an execution that is not applicable carries the code not_applicable", (t) => {
    const s = twoChecks();
    const e = at(s.checks, 1);
    e.applicability = NotApplicable;
    e.status = StatusNotStarted;
    e.reason_code = "internal_error";
    e.reason = "no package.json";
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      'execution E-0002 is not applicable but its reason_code is "internal_error"; the code of that state is "not_applicable"',
    ]);
  });

  test("an execution that is not selected carries a deselected code", (t) => {
    const s = twoChecks();
    deselect(s, "internal_error");
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      'execution E-0002 is not selected but its reason_code is "internal_error"; the code of that state is "deselected" or "deselected_by_fast"',
    ]);
  });
});

test("two executions of one Check in one Context", (t) => {
  const s = minimal();
  s.checks.push(newExecution({ ...at(s.checks, 0), id: "e2" }));
  finalize(s);
  assert.deepEqual(rejected(t, s), [
    'executions E-0001 and E-0002 are both of Check "syntax.parse" in context C-0002',
  ]);
});

describe("an execution that is not applicable or not selected has no Gate", () => {
  test("not applicable with a Gate", (t) => {
    const s = twoChecks();
    const e = at(s.checks, 1);
    e.applicability = NotApplicable;
    e.status = StatusNotStarted;
    e.reason_code = "not_applicable";
    e.reason = "no package.json";
    const f = finding("src/a.js", "Syntax error in src/a.js", true);
    f.check_id = "tests.existing";
    f.execution_id = "e2";
    s.findings = [f];
    finalize(s);
    const problems = rejected(t, s);
    assert.ok(
      problems.includes(
        "execution E-0002 is not applicable but lists 1 Finding and has gate=1; an execution that is not applicable or not selected has no Findings",
      ),
      problems.join("\n"),
    );
  });

  test("not selected with a Finding", (t) => {
    const s = twoChecks();
    deselect(s, "deselected");
    const f = finding("src/a.js", "Syntax error in src/a.js", false);
    f.check_id = "tests.existing";
    f.execution_id = "e2";
    s.findings = [f];
    finalize(s);
    const problems = rejected(t, s);
    assert.ok(
      problems.includes(
        "execution E-0002 is not selected but lists 1 Finding and has gate=0; an execution that is not applicable or not selected has no Findings",
      ),
      problems.join("\n"),
    );
  });
});

describe("selection and the executions agree on what was selected", () => {
  test("a selected execution whose Check is deselected", (t) => {
    const s = minimal();
    s.selection.effective_checks = [];
    s.selection.deselected_checks = ["syntax.parse"];
    s.selection.is_standard_scope = false;
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      'execution E-0001 is selected but Check "syntax.parse" is not in selection.effective_checks',
      'execution E-0001 is selected but Check "syntax.parse" is in selection.deselected_checks',
    ]);
  });

  test("a deselected execution whose Check is effective", (t) => {
    const s = twoChecks();
    deselect(s, "deselected");
    s.selection.effective_checks = ["syntax.parse", "tests.existing"];
    s.selection.deselected_checks = [];
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      'execution E-0002 is not selected but Check "tests.existing" is in selection.effective_checks',
      'execution E-0002 is not selected but Check "tests.existing" is not in selection.deselected_checks',
    ]);
  });
});

test("a family that is not the part of the Check ID before the first dot", (t) => {
  const s = minimal();
  at(s.checks, 0).family = "package";
  finalize(s);
  assert.deepEqual(rejected(t, s), [
    'execution E-0001 has family "package" but its Check "syntax.parse" is of family "syntax"',
  ]);
});

describe("an end before the start", () => {
  test("the Run", (t) => {
    const s = minimal();
    s.run.finished_at = new Date(s.run.started_at.getTime() - 1000);
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      "run.finished_at is before run.started_at",
    ]);
  });

  test("an execution, which ends at started_at plus duration_ms", (t) => {
    const s = minimal();
    const e = at(s.checks, 0);
    e.started_at = new Date(s.run.started_at.getTime() + 10);
    e.duration_ms = -5;
    finalize(s);
    assert.deepEqual(rejected(t, s), [
      "execution E-0001 has duration_ms -5, so it ends before it starts",
    ]);
  });
});

describe("the schema states the rules it can", () => {
  interface ExecutionDoc {
    status: string;
    reason_code: string | null;
    reason: string | null;
    applicability: string;
    family: string;
  }

  /** schemaProblems writes the base set, edits the document and validates it. */
  function schemaProblems(
    t: TestContext,
    edit: (doc: { checks: ExecutionDoc[] }) => void,
  ): string[] {
    const dir = join(tempDir(t), "run");
    write(dir, minimal(), { json: true, markdown: false });
    const doc = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as {
      checks: ExecutionDoc[];
    };
    edit(doc);
    return validateSchema(Buffer.from(JSON.stringify(doc)));
  }

  test("the base document passes", (t) => {
    assert.deepEqual(
      schemaProblems(t, () => undefined),
      [],
    );
  });

  test("a status that is not completed needs a reason_code", (t) => {
    const problems = schemaProblems(t, (doc) => {
      const e = at(doc.checks, 0);
      e.status = "tool_error";
      e.reason = "node exited with 7";
    });
    assert.notDeepEqual(problems, []);
    assert.ok(
      problems.some((p) => p.includes("/checks/0/reason_code")),
      problems.join("\n"),
    );
  });

  test("a status that is not completed needs a non-empty reason", (t) => {
    const problems = schemaProblems(t, (doc) => {
      const e = at(doc.checks, 0);
      e.status = "tool_error";
      e.reason_code = "internal_error";
      e.reason = "";
    });
    assert.ok(
      problems.some((p) => p.includes("/checks/0/reason")),
      problems.join("\n"),
    );
  });

  test("an execution that is not applicable needs one of the codes of that state", (t) => {
    const problems = schemaProblems(t, (doc) => {
      const e = at(doc.checks, 0);
      e.applicability = "not_applicable";
      e.status = "not_started";
      e.reason_code = "internal_error";
      e.reason = "no package.json";
    });
    assert.ok(
      problems.some((p) => p.includes("/checks/0/reason_code")),
      problems.join("\n"),
    );
  });

  test("every status but completed needs a reason_code, in the schema and in the validator alike", (t) => {
    const schema = JSON.parse(
      readFileSync(
        new URL("../schema/report.schema.json", import.meta.url),
        "utf8",
      ),
    ) as {
      $defs: { execution: { properties: { status: { enum: string[] } } } };
    };
    const statuses = schema.$defs.execution.properties.status.enum.filter(
      (st) => st !== "completed",
    );
    assert.equal(statuses.length, 9);
    for (const status of statuses) {
      const problems = schemaProblems(t, (doc) => {
        const e = at(doc.checks, 0);
        e.status = status;
        e.reason = "x";
      });
      assert.ok(
        problems.some((p) => p.includes("/checks/0/reason_code")),
        `${status}: ${problems.join("\n")}`,
      );
      // The validator names the same state, except for a selected and
      // applicable execution that never started, which another rule names.
      const s = minimal();
      const e = at(s.checks, 0);
      e.status = status as typeof e.status;
      e.reason = "x";
      const named = validateRules(s).some((p) =>
        p.includes(`has status "${status}" but reason_code is null`),
      );
      assert.equal(named, status !== "not_started", status);
    }
  });

  test("a family holds no dot", (t) => {
    const problems = schemaProblems(t, (doc) => {
      at(doc.checks, 0).family = "syntax.parse";
    });
    assert.ok(
      problems.some((p) => p.includes("/checks/0/family")),
      problems.join("\n"),
    );
  });
});

test("the rules need no schema: validateRules alone names each state", () => {
  const s = minimal();
  at(s.checks, 0).family = "package";
  assert.deepEqual(validateRules(s), [
    'execution E-0001 has family "package" but its Check "syntax.parse" is of family "syntax"',
  ]);
});
