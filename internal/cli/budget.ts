import { quote } from "../gocompat/fmt.ts";
import { parseInt64 } from "../gocompat/strconv.ts";
import { trimSpace } from "../gocompat/strings.ts";
import {
  type Duration,
  durationString,
  hour,
  minute,
  parseDuration,
  second,
  wrapInt64,
} from "../gocompat/time.ts";
import type { Limits } from "../limits/limits.ts";
import { usageError } from "./usage.ts";

// Budget sources as the Report records them.
export const budgetDefault = "default";
export const budgetFastDefault = "fast_default";
export const budgetFlag = "flag";
export const budgetCIJobTimeout = "ci_job_timeout";

export const defaultBudget: Duration = 2n * hour;
/** fastBudget is the default Budget of a --fast Run. */
export const fastBudget: Duration = 30n * minute;
// What a Run leaves to the CI job around itself when the job timeout is what
// limits the Budget.
const ciJobTimeoutMargin: Duration = 5n * minute;

// shortDuration writes a whole number of minutes as `2m` (or, with
// secondsFirst, as `60s`), else whole seconds as `90s`, else milliseconds.
function shortDuration(d: Duration, secondsFirst = false): string {
  const ms = d / 1_000_000n;
  if (!secondsFirst && ms % 60_000n === 0n) {
    return `${String(ms / 60_000n)}m`;
  }
  if (ms % 1_000n === 0n) {
    return `${String(ms / 1_000n)}s`;
  }
  return `${String(ms)}ms`;
}

// smallestBudget is the reserve for the Report plus the work time of the table
// of limits: two minutes in a real Run.
function smallestBudget(
  limits: Pick<Limits, "reserveMs" | "minimumWorkMs">,
): Duration {
  return BigInt(limits.reserveMs + limits.minimumWorkMs) * 1_000_000n;
}

/**
 * BudgetValue is the --budget flag. It remembers whether the flag was given,
 * so `--budget ""` is a usage error rather than the default.
 */
export interface BudgetValue {
  set: boolean;
  raw: string;
}

export interface Budget {
  budget: Duration;
  source: string;
}

/**
 * resolveBudget settles the Budget of a Run and where it came from: an
 * explicit --budget, else the --fast default, else the normal default. A
 * CI_JOB_TIMEOUT (seconds, as GitLab sets it) counts from the start of the job
 * (CI_JOB_STARTED_AT, read against `now`, the start of the Run): when the time
 * left minus five minutes is shorter than the Budget it replaces it. Without a
 * readable start time in the past the timeout counts from `now`, and warn says
 * so. A result below the smallest Budget is a usage error. An unreadable
 * CI_JOB_TIMEOUT is ignored and reported through warn. A --budget below the smallest Budget
 * (the reserve for the Report plus the work time of the table of limits, two
 * minutes in a real Run) is a usage error, like any other unusable --budget.
 */
export function resolveBudget(
  flag: BudgetValue,
  fast: boolean,
  getenv: (name: string) => string,
  warn: (message: string) => void,
  limits: Pick<Limits, "reserveMs" | "minimumWorkMs">,
  now: Date,
): Budget {
  let budget = fast ? fastBudget : defaultBudget;
  let source = fast ? budgetFastDefault : budgetDefault;
  if (flag.set) {
    let d: Duration | undefined;
    try {
      d = parseDuration(flag.raw);
    } catch {
      d = undefined;
    }
    if (d === undefined || d <= 0n) {
      throw usageError(
        `--budget must be a positive duration such as 45m or 1h30m, got ${quote(flag.raw)}`,
      );
    }
    const smallest = smallestBudget(limits);
    if (d < smallest) {
      throw usageError(
        `the Budget must be at least ${shortDuration(smallest)}; ${shortDuration(BigInt(limits.reserveMs) * 1_000_000n, true)} of it are kept for writing the Report`,
      );
    }
    budget = d;
    source = budgetFlag;
  }

  const raw = trimSpace(getenv("CI_JOB_TIMEOUT"));
  if (raw === "") {
    return { budget, source };
  }
  let secs: bigint | undefined;
  try {
    secs = parseInt64(raw);
  } catch {
    secs = undefined;
  }
  if (secs === undefined || secs <= 0n) {
    warn(
      `warning: ignoring CI_JOB_TIMEOUT=${quote(raw)}, it is not a number of seconds`,
    );
    return { budget, source };
  }
  // time.Duration(secs) * time.Second: int64 arithmetic, which wraps.
  const timeout = wrapInt64(secs * second);
  const used = jobTimeUsed(getenv, now, warn);
  // Whole seconds: the used time is rounded up, so the Budget is never more
  // than the job has left.
  const left = timeout - used - ciJobTimeoutMargin;
  const candidate = left - (left % second);
  if (candidate >= budget) {
    return { budget, source };
  }
  const smallest = smallestBudget(limits);
  if (candidate < smallest) {
    throw usageError(
      `CI_JOB_TIMEOUT is ${durationString(timeout)}, the job has already used ${durationString(used)}, the margin is ${durationString(ciJobTimeoutMargin)}: the Run would have less than the smallest Budget of ${shortDuration(smallest)}`,
    );
  }
  return { budget: candidate, source: budgetCIJobTimeout };
}

// An ISO 8601 time with a zone, as GitLab writes CI_JOB_STARTED_AT
// (2026-11-12T10:00:00Z); Date.parse alone would accept far looser text.
const isoTime =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;

/**
 * jobTimeUsed is the time the CI job has used when the Run starts, in whole
 * seconds rounded up: the time from CI_JOB_STARTED_AT to now. Without a
 * readable start time in the past it is zero (the timeout counts from the
 * start of the Run) and warn says why.
 */
function jobTimeUsed(
  getenv: (name: string) => string,
  now: Date,
  warn: (message: string) => void,
): Duration {
  const raw = trimSpace(getenv("CI_JOB_STARTED_AT"));
  const fallback = "counting CI_JOB_TIMEOUT from the start of this Run";
  if (raw === "") {
    warn(`warning: CI_JOB_STARTED_AT is not set, ${fallback}`);
    return 0n;
  }
  const at = isoTime.test(raw) ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(at)) {
    warn(`warning: CI_JOB_STARTED_AT=${quote(raw)} is not a time, ${fallback}`);
    return 0n;
  }
  const ms = now.getTime() - at;
  if (ms < 0) {
    warn(
      `warning: CI_JOB_STARTED_AT=${quote(raw)} is in the future, ${fallback}`,
    );
    return 0n;
  }
  const seconds = BigInt(Math.ceil(ms / 1000));
  return seconds * second;
}
