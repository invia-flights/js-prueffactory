// Settings that hide results (Go: test_visibility.go).
import type { Limitation } from "../resultset/types.ts";
import type { Input } from "./input.ts";
import type { SuiteEvents } from "./test_events.ts";
import { testsExistingID } from "./names.ts";

/**
 * dryRunLimitation is the Limitation for Mocha's dry-run, which the project
 * set in its test command or its configuration and the run switched off.
 * The text is the same for both, so that a Suite that has both lists it once.
 */
export function dryRunLimitation(input: Input): Limitation {
  return {
    reason_code: "test_command_override",
    message:
      "The project sets Mocha's dry-run, which reports every test as passed without running it. It is switched off, so that the results are real.",
    check_id: testsExistingID,
    path: input.manifestPath(),
  };
}

/**
 * eventLimitations are the Limitations a suite's events add to the Report:
 * the project's own bail and dry-run settings that the run switched off, and the counts
 * the reporter could not see in full. The project's command line is known
 * before the run, so its overrides are listed by commandOverrides; what a
 * configuration file sets is only known to Mocha itself, and arrives as an
 * event.
 */
export function eventLimitations(
  input: Input,
  ev: SuiteEvents,
  dryRunListed = false,
): Limitation[] {
  const manifest = input.manifestPath();
  const out: Limitation[] = [];
  if (ev.projectDryRun && !dryRunListed) {
    out.push(dryRunLimitation(input));
  }
  if (ev.projectBail) {
    out.push({
      reason_code: "test_command_override",
      message:
        "The project's Mocha configuration sets bail, which stops the run at the first failure. It is switched off with --no-bail, so that one failure does not hide the rest.",
      check_id: testsExistingID,
      path: manifest,
    });
  }
  if (ev.partial !== "") {
    out.push({
      reason_code: "test_counts_lower_bound",
      message: `${partialReason(ev.partial)} The counts of found, never-run and focused tests are lower bounds.`,
      check_id: testsExistingID,
      path: manifest,
    });
  }
  return out;
}

/** MiB is a mebibyte, for the texts about the event file limits. */
const MiB = 1 << 20;

/** sizeText says a limit in bytes: whole MiB as "N MiB", else as bytes. */
function sizeText(bytes: number): string {
  return bytes % MiB === 0
    ? `${String(bytes / MiB)} MiB`
    : `${String(bytes)} bytes`;
}

/**
 * eventGapText says what of the test event file the tool did not read, or
 * is "" when it read all of it: the lines over the line limit that it
 * skipped, and the bytes beyond the file limit.
 */
export function eventGapText(ev: SuiteEvents): string {
  const parts: string[] = [];
  if (ev.skippedLines > 0) {
    parts.push(
      ev.skippedLines === 1
        ? `1 line of the test event file was longer than ${sizeText(ev.lineLimit)} and was skipped`
        : `${String(ev.skippedLines)} lines of the test event file were longer than ${sizeText(ev.lineLimit)} and were skipped`,
    );
  }
  if (ev.unreadBytes > 0) {
    parts.push(
      `the test event file is larger than ${sizeText(ev.fileLimit)}, so only the first ${sizeText(ev.fileLimit)} were read and the last ${String(ev.unreadBytes)} bytes were not read`,
    );
  }
  return parts.join("; ");
}

/**
 * eventGapLimitations is the Limitation for a test event file that the tool
 * read only in part. A gap in the events says nothing about the tests, so
 * the counts are lower bounds, a test whose result may be in the gap is not
 * counted as never run, and a run is not called aborted for its missing end.
 */
export function eventGapLimitations(
  input: Input,
  ev: SuiteEvents,
): Limitation[] {
  if (!ev.incomplete) {
    return [];
  }
  return [
    {
      reason_code: "test_events_skipped",
      message: `${capitalize(eventGapText(ev))}. The counts of tests are lower bounds: a test whose result was in the part that was not read is not counted, and no test is reported as never run or as stopped because of the gap.`,
      check_id: testsExistingID,
      path: input.manifestPath(),
    },
  ];
}

/** capitalize upper-cases the first letter of s. */
function capitalize(s: string): string {
  return s.slice(0, 1).toUpperCase() + s.slice(1);
}

/** partialReason says why the reporter could not announce every test. */
function partialReason(code: string): string {
  if (code === "parallel") {
    return "Mocha runs the test files in parallel worker processes, so the reporter sees a test only when it has run, and never sees the tests that a .only excluded or that a file which failed to load held.";
  }
  return `Mocha did not announce every test (${code}).`;
}
