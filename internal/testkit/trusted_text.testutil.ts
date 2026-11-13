// The test kit's rule on trusted fields (spec 21, ticket 15): a Check that
// writes project text into a title, message, reason or Limitation message
// makes the engine repair the field and count it in
// report_completeness.trusted_text_repaired. The Report stays valid, so only
// a test can notice. Every helper of the kit that reads the Report of a Run
// calls assertNoTrustedTextRepair, and a test that needs a repaired field on
// purpose opts out by naming itself in allowTrustedTextRepair.
import assert from "node:assert/strict";

/**
 * TrustedTextOptOut is the option of the kit's Run helpers (standInRun,
 * realRun) for a test that repairs a trusted field on purpose. The value is
 * the name of the test: a fast test lists every name (opt_out.test.ts), so a
 * new opt-out shows in a review.
 */
export interface TrustedTextOptOut {
  allowTrustedTextRepair?: string;
}

/** repairLines are the lines of stderr that name a Check and the field the engine repaired. */
export function repairLines(stderr: string): string[] {
  return stderr
    .split("\n")
    .filter((l) => l.includes("repaired trusted text of"));
}

/**
 * assertNoTrustedTextRepair fails the test when the Report of a Run counts a
 * repaired trusted field. The message names each Check and field, as the
 * Run's progress lines do.
 */
export function assertNoTrustedTextRepair(
  report: unknown,
  stderr: string,
): void {
  const completeness = (
    report as { report_completeness?: { trusted_text_repaired?: unknown } }
  ).report_completeness;
  const repaired = completeness?.trusted_text_repaired;
  if (typeof repaired !== "number" || repaired === 0) {
    return;
  }
  const lines = repairLines(stderr);
  assert.fail(
    `report_completeness.trusted_text_repaired is ${String(repaired)}: a Check wrote project text into a trusted field.\n` +
      (lines.length > 0
        ? lines.join("\n")
        : "(no line on stderr names the Check and the field)"),
  );
}
