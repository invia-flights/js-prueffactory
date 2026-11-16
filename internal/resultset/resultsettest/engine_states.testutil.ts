// The states of a result set the engine can write, as rules a hand-built set
// is held to. The validator (validate.ts) accepts every set that is
// consistent; this file is stricter, for the sets behind the golden Reports:
// it fails for a state that no Run produces, such as a Check that is not
// applicable and gives no reason, so that the renderers are tested on the
// shapes a real Run writes.
//
// Each rule names the engine code that writes the state.

import {
  NotApplicable,
  ReasonDeselectedByFast,
  RunCancelled,
  type Set,
  StatusBudgetExhausted,
  StatusCancelled,
  StatusCompleted,
  StatusNotStarted,
  StatusPartial,
} from "../types.ts";

/**
 * engineStateProblems returns one message per state of the set that the
 * engine does not write. It is empty for a set a Run could have produced.
 */
export function engineStateProblems(s: Set): string[] {
  const problems: string[] = [];
  const add = (id: string, msg: string): void => {
    problems.push(`execution ${id}: ${msg}`);
  };
  for (const e of s.checks) {
    const at = `${e.check_id} in ${e.context_id}`;
    const reason = e.reason ?? "";
    if (e.applicability === NotApplicable) {
      // schedule.ts executeAll: reason_code not_applicable, the placement's text.
      if (e.reason_code !== "not_applicable" || reason === "") {
        add(
          e.id,
          `${at} is not applicable and must say reason_code not_applicable with a reason, as executeAll writes it`,
        );
      }
      continue;
    }
    if (!e.selected && e.status === StatusNotStarted) {
      // execution.ts deselectedResult: "deselected", or "deselected_by_fast" with --fast.
      const fast = e.reason_code === ReasonDeselectedByFast;
      if (!fast && e.reason_code !== "deselected") {
        add(
          e.id,
          `${at} is deselected and must say reason_code deselected or ${ReasonDeselectedByFast}, as deselectedResult writes it`,
        );
      }
      if (reason === "") {
        add(e.id, `${at} is deselected and must say why`);
      }
      if (fast && !s.selection.fast) {
        add(e.id, `${at} is deselected by --fast but selection.fast is false`);
      }
      if (!s.selection.deselected_checks.includes(e.check_id)) {
        add(e.id, `${at} is deselected but not in selection.deselected_checks`);
      }
      continue;
    }
    if (e.status === StatusCompleted || e.status === StatusNotStarted) {
      continue;
    }
    // Every status that is not completed says why. A Check may leave the
    // reason text out, but never the code (Result.reasonCode of every Check,
    // reasonFor and stopped in schedule.ts).
    if (e.reason_code === null) {
      add(e.id, `${at} is ${e.status} and must say a reason_code`);
    }
    if (e.status === StatusCancelled) {
      if (e.reason_code !== "cancelled") {
        add(e.id, `${at} is cancelled and must say reason_code cancelled`);
      }
      if (s.run.status !== RunCancelled) {
        add(
          e.id,
          `${at} is cancelled but run.status is ${s.run.status} (executeAll sets cancelled for any cancelled execution)`,
        );
      }
    }
    if (
      e.status === StatusBudgetExhausted &&
      e.reason_code !== "budget_exhausted"
    ) {
      add(
        e.id,
        `${at} ran out of Budget and must say reason_code budget_exhausted`,
      );
    }
    if (e.status === StatusPartial && reason === "") {
      // A partial Check says what it could not examine (security_patterns,
      // ToolOutputs.apply, runtime_unhandled_rejections).
      add(e.id, `${at} is partial and must say what it could not examine`);
    }
  }
  return problems;
}
