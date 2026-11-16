import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ExitGate,
  ExitIncomplete,
  ExitInterrupted,
  exitCode,
} from "./exitcode.ts";
import { finalize } from "./finalize.ts";
import { handMade } from "./helpers.testutil.ts";
import {
  noPackageFound,
  noPackageFoundMessage,
  nothingExamined,
  nothingExaminedMessage,
  runLimitation,
} from "./run_limitations.ts";
import {
  Applicable,
  NotApplicable,
  RunCancelled,
  RunCompleted,
  RunIncomplete,
  type Set,
  StatusCompleted,
  StatusNotStarted,
} from "./types.ts";
import { validate } from "./validate.ts";

// Spec 20, finding M8 and C13, at Seam B: a hand-built result set goes through
// finalize, the exit-code mapping and the validator.

// emptyRun is a finalized set in which every selected execution is not
// applicable, such as `--only repository.helm` on a project without a chart.
function emptyRun(): Set {
  const s = handMade();
  s.findings = [];
  for (const e of s.checks) {
    e.applicability = NotApplicable;
    e.status = StatusNotStarted;
    e.reason_code = "not_applicable";
    e.reason = "the project has nothing for this Check to examine";
  }
  finalize(s);
  return s;
}

// folderSet is a set for a folder without package.json: the project Context
// only, with the Checks that apply to a folder.
function folderSet(withFindings: boolean): Set {
  const s = handMade();
  s.contexts = s.contexts.filter((c) => c.kind !== "package");
  for (const e of s.checks) {
    e.context_id = "C-0001";
    e.check_id = "quality.size";
    e.family = "quality";
  }
  for (const f of s.findings) {
    f.context_id = "C-0001";
    f.check_id = "quality.size";
  }
  if (!withFindings) {
    s.findings = [];
  }
  s.selection.effective_checks = ["quality.size"];
  s.limitations.push(runLimitation(noPackageFound));
  return s;
}

function nothingExaminedOf(s: Set): string[] {
  return s.limitations
    .filter((l) => l.reason_code === nothingExamined)
    .map((l) => l.message);
}

test("a set in which every selected execution is not applicable is incomplete, with the Limitation and exit code 2", () => {
  const s = emptyRun();

  assert.deepEqual(nothingExaminedOf(s), [nothingExaminedMessage]);
  assert.equal(s.run.status, RunIncomplete);
  assert.equal(s.run.exit_code, ExitIncomplete);
  assert.equal(exitCode(s), ExitIncomplete);
  assert.deepEqual(validate(s), []);
});

test("the message of the Limitation is the fixed sentence", () => {
  assert.equal(
    nothingExaminedMessage,
    "No selected Check applies to this project, so the Run examined nothing.",
  );
  assert.equal(
    noPackageFoundMessage,
    "The project has no package.json, so the Run examined no package.",
  );
});

test("the validator rejects the status completed for a set that examined nothing", () => {
  const s = emptyRun();
  s.run.status = RunCompleted;

  assert.match(validate(s).join("\n"), /run\.status is "completed"/);
});

test("the validator rejects the status incomplete without the Limitation", () => {
  const s = emptyRun();
  s.limitations = s.limitations.filter(
    (l) => l.reason_code !== nothingExamined,
  );

  const problems = validate(s).join("\n");
  assert.match(problems, /Limitation nothing_examined/);
});

test("the validator rejects the status incomplete when every selected Check that applies completed and the Report has no Limitation of the Run", () => {
  const s = handMade();
  finalize(s);
  s.run.status = RunIncomplete;

  assert.match(validate(s).join("\n"), /run\.status is "incomplete"/);
});

test("the validator rejects the Limitation nothing_examined in a Report with a selected Check that applies", () => {
  const s = handMade();
  finalize(s);
  s.limitations.push(runLimitation(nothingExamined));
  s.run.status = RunIncomplete;
  s.run.exit_code = ExitIncomplete;

  assert.match(
    validate(s).join("\n"),
    /Limitation nothing_examined, but a selected Check applies/,
  );
});

test("a deselected Check that ran as a prerequisite does not count as examined", () => {
  const s = handMade();
  s.findings = [];
  const [first, second] = s.checks;
  assert.ok(first !== undefined && second !== undefined);
  first.applicability = NotApplicable;
  first.status = StatusNotStarted;
  first.reason_code = "not_applicable";
  first.reason = "the project has nothing for this Check to examine";
  // A prerequisite is another Check than the one that is selected.
  second.check_id = "package.install";
  second.family = "package";
  second.selected = false;
  second.applicability = Applicable;
  second.status = StatusCompleted;
  s.selection.deselected_checks = ["package.install"];
  finalize(s);

  assert.deepEqual(nothingExaminedOf(s), [nothingExaminedMessage]);
  assert.equal(s.run.exit_code, ExitIncomplete);
  assert.deepEqual(validate(s), []);
});

test("a set with one selected Check that applies has no Limitation nothing_examined", () => {
  const s = handMade();
  finalize(s);

  assert.deepEqual(nothingExaminedOf(s), []);
  assert.equal(s.run.status, RunCompleted);
});

test("an interrupted Run stays 130 whether or not it examined anything", () => {
  const s = emptyRun();
  s.run.status = RunCancelled;

  assert.equal(exitCode(s), ExitInterrupted);
});

test("a Limitation no_package_found makes a Run incomplete with exit code 2, and the Gate of a Check wins", () => {
  const s = folderSet(false);
  // Two executions of one Check in one Context are no valid Report.
  s.checks.length = 1;
  finalize(s);

  assert.equal(s.run.status, RunIncomplete);
  assert.equal(s.run.exit_code, ExitIncomplete);
  assert.equal(exitCode(s), ExitIncomplete);
  assert.deepEqual(validate(s), []);

  const gated = folderSet(true);
  gated.checks.length = 1;
  finalize(gated);
  assert.equal(exitCode(gated), ExitGate);
  assert.equal(gated.run.status, RunIncomplete);
});

test("the validator rejects the Limitation no_package_found in a Report that has a package", () => {
  const s = handMade();
  s.limitations.push(runLimitation(noPackageFound));
  finalize(s);

  assert.match(
    validate(s).join("\n"),
    /Limitation no_package_found, but a Context is a package/,
  );
});

test("the validator rejects the status completed next to the Limitation no_package_found", () => {
  const s = folderSet(false);
  s.checks.length = 1;
  finalize(s);
  s.run.status = RunCompleted;

  assert.match(validate(s).join("\n"), /run\.status is "completed"/);
});

test("the validator rejects a Report with no package Context and no Limitation no_package_found", () => {
  const s = folderSet(false);
  s.checks.length = 1;
  s.limitations = s.limitations.filter((l) => l.reason_code !== noPackageFound);
  finalize(s);

  assert.match(
    validate(s).join("\n"),
    /limitations: no Context is a package, but the Report has no Limitation no_package_found/,
  );
});

test("a code that is no Limitation of the Run is an internal error", () => {
  assert.throws(
    () => runLimitation("findings_cut" as never),
    /internal error: findings_cut is no Limitation of the Run/,
  );
});
