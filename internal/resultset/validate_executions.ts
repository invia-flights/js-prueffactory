import { quote } from "../gocompat/fmt.ts";
import {
  type Execution,
  NotApplicable,
  ReasonDeselectedByFast,
  type Set,
  StatusBlocked,
  StatusBudgetExhausted,
  StatusCancelled,
  StatusInfrastructureError,
  StatusNotStarted,
  StatusPartial,
  StatusTimedOut,
  StatusToolError,
  StatusUnsupported,
} from "./types.ts";
import type { Validator } from "./validate.ts";

// Spec 22, ticket 03 (finding M5): the rules about the executions of a Report
// that a bug in a Check or in the engine could break and no other rule
// notices. The schema states the ones JSON Schema can (report.schema.json,
// `$defs.execution`).

/** notApplicableCode is the engine's reason code of an execution that has nothing to examine (schedule.ts executeAll). */
const notApplicableCode = "not_applicable";

/** deselectedCodes are the engine's reason codes of a Check the Selection left out (execution.ts deselectedResult). */
const deselectedCodes: readonly string[] = [
  "deselected",
  ReasonDeselectedByFast,
];

/**
 * didNotComplete holds every known status but completed. A status that is none
 * of them is named by the schema's enum, and this rule stays quiet about it.
 */
const didNotComplete: ReadonlySet<string> = new globalThis.Set([
  StatusNotStarted,
  StatusPartial,
  StatusBlocked,
  StatusUnsupported,
  StatusTimedOut,
  StatusBudgetExhausted,
  StatusCancelled,
  StatusToolError,
  StatusInfrastructureError,
]);

/** familyOf is the part of a Check ID before the first dot. */
function familyOf(checkID: string): string {
  const dot = checkID.indexOf(".");
  return dot < 0 ? checkID : checkID.slice(0, dot);
}

function findingsText(n: number): string {
  return `${String(n)} ${n === 1 ? "Finding" : "Findings"}`;
}

/**
 * executionRules checks, for every execution: that one that did not complete
 * says why, that an execution that is not applicable or not selected carries
 * the engine's code for that state and no Finding, that there is one execution
 * per Check and Context, that `selection` agrees with `selected`, that
 * `family` belongs to the Check ID, and that no end lies before its start. An
 * execution has no finished_at; its end is started_at plus duration_ms.
 */
export function executionRules(v: Validator, s: Set): void {
  const seen = new Map<string, string>();
  const effective = new globalThis.Set(s.selection.effective_checks);
  const deselected = new globalThis.Set(s.selection.deselected_checks);
  for (const e of s.checks) {
    reasonRules(v, e);
    const key = `${e.check_id}\u0000${e.context_id}`;
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, e.id);
    } else {
      v.add(
        `executions ${first} and ${e.id} are both of Check ${quote(e.check_id)} in context ${e.context_id}`,
      );
    }
    const idle = e.applicability === NotApplicable || !e.selected;
    if (idle && (e.finding_ids.length > 0 || e.gate > 0)) {
      const state =
        e.applicability === NotApplicable ? "not applicable" : "not selected";
      v.add(
        `execution ${e.id} is ${state} but lists ${findingsText(e.finding_ids.length)} and has gate=${String(e.gate)}; an execution that is not applicable or not selected has no Findings`,
      );
    }
    selectionRules(v, e, effective.has(e.check_id), deselected.has(e.check_id));
    const family = familyOf(e.check_id);
    if (e.family !== family) {
      v.add(
        `execution ${e.id} has family ${quote(e.family)} but its Check ${quote(e.check_id)} is of family ${quote(family)}`,
      );
    }
    if (e.duration_ms !== null && e.duration_ms < 0) {
      v.add(
        `execution ${e.id} has duration_ms ${String(e.duration_ms)}, so it ends before it starts`,
      );
    }
  }
  if (s.run.finished_at.getTime() < s.run.started_at.getTime()) {
    v.add("run.finished_at is before run.started_at");
  }
}

/** reasonRules: a status that is not completed has a reason code and a reason, and an execution that never ran has the code of its state. */
function reasonRules(v: Validator, e: Execution): void {
  // An execution that is selected and applicable and never started is one
  // defect that executions() in validate.ts already names.
  const neverStarted =
    e.status === StatusNotStarted &&
    e.selected &&
    e.applicability !== NotApplicable;
  if (didNotComplete.has(e.status) && !neverStarted) {
    const said = `execution ${e.id} has status ${quote(e.status)} but`;
    if (e.reason_code === null) {
      v.add(
        `${said} reason_code is null; an execution that did not complete has a reason_code`,
      );
    }
    if (e.reason === null || e.reason === "") {
      v.add(
        `${said} reason is ${e.reason === null ? "null" : "empty"}; an execution that did not complete has a reason`,
      );
    }
  }
  if (e.reason_code === null || e.status !== StatusNotStarted) {
    // An execution that ran as a prerequisite without being selected keeps the
    // code of its result.
    return;
  }
  if (!e.selected) {
    if (!deselectedCodes.includes(e.reason_code)) {
      v.add(
        `execution ${e.id} is not selected but its reason_code is ${quote(e.reason_code)}; the code of that state is "deselected" or "deselected_by_fast"`,
      );
    }
  } else if (
    e.applicability === NotApplicable &&
    e.reason_code !== notApplicableCode
  ) {
    v.add(
      `execution ${e.id} is not applicable but its reason_code is ${quote(e.reason_code)}; the code of that state is ${quote(notApplicableCode)}`,
    );
  }
}

/** selectionRules: selection.effective_checks and selection.deselected_checks say what `selected` says. */
function selectionRules(
  v: Validator,
  e: Execution,
  inEffective: boolean,
  inDeselected: boolean,
): void {
  if (inEffective && inDeselected) {
    // consistency() names a Check that is in both lists.
    return;
  }
  const check = quote(e.check_id);
  if (e.selected) {
    if (!inEffective) {
      v.add(
        `execution ${e.id} is selected but Check ${check} is not in selection.effective_checks`,
      );
    }
    if (inDeselected) {
      v.add(
        `execution ${e.id} is selected but Check ${check} is in selection.deselected_checks`,
      );
    }
    return;
  }
  if (inEffective) {
    v.add(
      `execution ${e.id} is not selected but Check ${check} is in selection.effective_checks`,
    );
  }
  if (!inDeselected) {
    v.add(
      `execution ${e.id} is not selected but Check ${check} is not in selection.deselected_checks`,
    );
  }
}
