import {
  ContextPackage,
  type Execution,
  type Limitation,
  NotApplicable,
  RunCancelled,
  type Set,
  StatusCompleted,
} from "./types.ts";

// Two Limitations belong to the whole Run, not to a Check: the Run examined
// nothing, or it examined no package. Each makes the Run `incomplete` with
// exit code 2, because an exit code of 0 and "0 of 0" read like a pass for a
// Run that looked at nothing. Their messages are fixed sentences.

/** nothingExamined is the code of the Limitation of a Run with no applicable selected Check. */
export const nothingExamined = "nothing_examined";
export const nothingExaminedMessage =
  "No selected Check applies to this project, so the Run examined nothing.";

/** noPackageFound is the code of the Limitation of a Run on a folder without package.json. */
export const noPackageFound = "no_package_found";
export const noPackageFoundMessage =
  "The project has no package.json, so the Run examined no package.";

/** runLimitationMessages holds the fixed sentence of each Limitation of the Run. */
const runLimitationMessages: Readonly<Record<string, string>> = {
  [nothingExamined]: nothingExaminedMessage,
  [noPackageFound]: noPackageFoundMessage,
};

/** runLimitation builds the Limitation of the Run for one of the two codes. */
export function runLimitation(
  code: typeof nothingExamined | typeof noPackageFound,
): Limitation {
  const message = runLimitationMessages[code];
  if (message === undefined) {
    throw new Error(`internal error: ${code} is no Limitation of the Run`);
  }
  return { reason_code: code, message, check_id: null, path: null };
}

/** hasLimitation says whether the set has a Limitation with that reason code. */
export function hasLimitation(s: Set, code: string): boolean {
  return s.limitations.some((l) => l.reason_code === code);
}

/**
 * examinedNothing says that no selected Check is applicable in any Context.
 * A Check that is applicable but did not complete is not "nothing": the Run
 * looked, and the exit code for that is the Check's own.
 */
export function examinedNothing(s: Set): boolean {
  return !s.checks.some((e) => e.selected && e.applicability !== NotApplicable);
}

/**
 * hasIncompleteCheck says that a selected Check that applies did not
 * complete. Together with the Limitations of the Run it decides run.status.
 */
export function hasIncompleteCheck(s: Set): boolean {
  return s.checks.some(isIncompleteCheck);
}

/** isIncompleteCheck says that a selected execution applies and did not complete. */
export function isIncompleteCheck(e: Execution): boolean {
  return (
    e.selected &&
    e.applicability !== NotApplicable &&
    e.status !== StatusCompleted
  );
}

/** hasPackage says whether Discovery found a package.json. */
export function hasPackage(s: Set): boolean {
  return s.contexts.some((c) => c.kind === ContextPackage);
}

/**
 * incompleteRun says that the Run's Limitations alone make it incomplete:
 * it examined nothing, or it examined no package. A cancelled Run is
 * cancelled, whatever it found.
 */
export function incompleteByLimitation(s: Set): boolean {
  return (
    s.run.status !== RunCancelled &&
    (hasLimitation(s, nothingExamined) || hasLimitation(s, noPackageFound))
  );
}

/**
 * addRunLimitations adds the Limitation nothing_examined to a set whose
 * selected Checks are all not applicable. finalize calls it. The Limitation
 * no_package_found comes from the engine, which knows Discovery's result.
 */
export function addRunLimitations(s: Set): void {
  if (examinedNothing(s) && !hasLimitation(s, nothingExamined)) {
    s.limitations.push(runLimitation(nothingExamined));
  }
}
