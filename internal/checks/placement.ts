import type { Context, Project } from "../discovery/discovery.ts";
import type { Unsupported } from "../discovery/testcommand.ts";
import {
  type Applicability,
  NotApplicable,
  Unknown,
} from "../resultset/types.ts";
import { type Entry, PerProject } from "./catalog.ts";
import type { Check } from "./check.ts";

/**
 * Placement is one Check in one Context, with its Applicability there. Runs
 * and `list-checks` both ask for Placements, so they agree on what a Check
 * covers.
 */
export interface Placement {
  context: Context;
  applicability: Applicability;
  reason: string;
  /**
   * failure is set when the Check threw while the tool asked whether it
   * applies. applicability and reason then carry no answer.
   */
  failure: ApplicabilityFailure | null;
  /**
   * unsupported is the status that Discovery alone decides (Check.unsupported):
   * the Check ends unsupported in this Context. It is null for a Check that
   * does not apply, for one that threw, and for one Discovery has no
   * objection to.
   */
  unsupported: Unsupported | null;
}

/**
 * ApplicabilityFailure is what is kept of an error that a Check's
 * applicability function threw. The class name goes into the Report; the
 * message and the stack can carry project text, so they go to stderr only.
 */
export interface ApplicabilityFailure {
  /** className is the error's class name, such as RangeError. */
  className: string;
  /** stack is the error's stack for the bug report, or its text when it has none. */
  stack: string;
}

/**
 * ReasonApplicabilityFailed is the fixed reason of a Check that failed while
 * the tool decides whether it applies. The class name of the error follows.
 */
export const ReasonApplicabilityFailed =
  "the Check failed while the tool decided whether it applies";

/** applicabilityFailedReason is the reason text for a failure: fixed words and the class name. */
export function applicabilityFailedReason(f: ApplicabilityFailure): string {
  return `${ReasonApplicabilityFailed}: ${f.className}`;
}

/**
 * applicabilityWarning is the line for stderr when a Check failed while the
 * tool decided whether it applies: the Check ID, the Context and the stack.
 */
export function applicabilityWarning(
  checkID: string,
  contextID: string,
  f: ApplicabilityFailure,
): string {
  return `warning: ${checkID} failed in ${contextID} while the tool decided whether it applies; this is a bug of the tool: ${f.stack}`;
}

// classNameOf names the class of a thrown value. Anything that is not a plain
// identifier counts as "Error", so that a name never carries project text.
export function classNameOf(v: unknown): string {
  if (typeof v === "object" && v !== null) {
    const name = (v as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === "string" && /^[A-Za-z_$][\w$]{0,63}$/.test(name)) {
      return name;
    }
  }
  return "Error";
}

function failureOf(v: unknown): ApplicabilityFailure {
  let stack: string;
  if (v instanceof Error) {
    stack = v.stack ?? `${v.name}: ${v.message}`;
  } else {
    try {
      stack = `thrown value: ${String(v)}`;
    } catch {
      stack = "thrown value that cannot be printed";
    }
  }
  return { className: classNameOf(v), stack };
}

/**
 * placements lists where a Check applies. Per-package Checks get one
 * Placement in every package Context, per-project Checks one in the project
 * Context. A per-package Check in a project without packages gets one
 * not_applicable Placement in the project Context, so a Check is never left
 * out silently.
 */
export function placements(
  proj: Project,
  entry: Pick<Entry, "scope">,
  impl: Check,
): Placement[] {
  const place = (c: Context): Placement => {
    try {
      const [applicability, reason] = impl.applicability(proj, c);
      const unsupported =
        applicability === NotApplicable
          ? null
          : (impl.unsupported?.(proj, c) ?? null);
      return { context: c, applicability, reason, failure: null, unsupported };
    } catch (v) {
      // A throw of any kind, a stack overflow included, costs this Check in
      // this Context its answer and nothing else.
      return {
        context: c,
        applicability: Unknown,
        reason: "",
        failure: failureOf(v),
        unsupported: null,
      };
    }
  };
  const project = proj.contexts[0];
  if (project === undefined) {
    throw new Error("checks: the project has no project Context");
  }
  if (entry.scope === PerProject) {
    return [place(project)];
  }
  const out: Placement[] = [];
  for (const c of proj.contexts) {
    if (c.package !== null) {
      out.push(place(c));
    }
  }
  if (out.length === 0) {
    out.push({
      context: project,
      applicability: NotApplicable,
      reason: "the project has no package.json",
      failure: null,
      unsupported: null,
    });
  }
  return out;
}
