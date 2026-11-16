import { findingsCut } from "../resultset/reason_codes.ts";
import {
  type Limitation,
  type Location,
  StatusCompleted,
  StatusPartial,
} from "../resultset/types.ts";
import { newLimitation } from "../resultset/zero.ts";
import type { Result } from "./input.ts";

/**
 * maxFindings is how many Findings of one Check the Report keeps. A Check that
 * finds more cuts the list with cutFindings and says so in the Limitation
 * `findings_cut`.
 */
export const maxFindings = 2000;

/**
 * maxLocations is how many locations one Finding keeps. A Finding about a ring
 * of 1,000 modules lists the first 100 of them and says how many it left out
 * (cutLocations).
 */
export const maxLocations = 100;

/** CutFindingsSpec says what a Check cut and how its Limitation words it. */
export interface CutFindingsSpec {
  checkID: string;
  /**
   * what names the things that were counted, after the number kept: "type
   * errors", "hits of this Check".
   */
  what: string;
  /**
   * order says which ones stay: "first" (the default, the first in the order of
   * the list) or "largest" (the list was sorted by size, biggest first).
   */
  order?: "first" | "largest";
  /** cap is the number kept; it is maxFindings unless a Check has its own. */
  cap?: number;
  /** note is a sentence added after the count, such as what is still complete. */
  note?: string;
  /** path is the path of the Limitation, for a Check that names a file. */
  path?: string;
}

/** CutFindings is what cutFindings hands back. */
export interface CutFindings<T> {
  kept: T[];
  /** cut is how many were left out, those of alreadyCut included. */
  cut: number;
  /** limitation is the Limitation `findings_cut`, or null when nothing was cut. */
  limitation: Limitation | null;
}

/**
 * cutFindings keeps the first cap of a list that the Check has put in the order
 * it wants to keep, and gives the Limitation `findings_cut` that says how many
 * were kept and how many more were found. alreadyCut counts those that the
 * Check or its tool dropped before the list was made. It words the Limitation
 * of every Check that cuts one list of Findings to a cap. Two Checks word their
 * own `findings_cut` Limitation, with the code `findingsCut`, because what they
 * say is not "the first N were kept": lint.existing (Biome's own count of the
 * diagnostics it did not print) and schema.drift (a cap per kind of Finding
 * in one package, 200 changed and 200 created files).
 */
export function cutFindings<T>(
  items: readonly T[],
  spec: CutFindingsSpec,
  alreadyCut = 0,
): CutFindings<T> {
  const cap = spec.cap ?? maxFindings;
  const kept = items.length > cap ? items.slice(0, cap) : [...items];
  const cut = items.length - kept.length + alreadyCut;
  if (cut <= 0) {
    return { kept, cut: 0, limitation: null };
  }
  const lead =
    spec.order === "largest"
      ? `the ${String(cap)} largest`
      : `the first ${String(cap)}`;
  const fields: Partial<Limitation> = {
    reason_code: findingsCut,
    check_id: spec.checkID,
    message: `The Report keeps ${lead} ${spec.what}; ${String(cut)} more were found and are left out.${spec.note === undefined ? "" : " " + spec.note}`,
  };
  if (spec.path !== undefined) {
    fields.path = spec.path;
  }
  return { kept, cut, limitation: newLimitation(fields) };
}

/**
 * partialForCapped makes a Check that completed `partial` with the reason code
 * `findings_cut`, for a Check whose only gap is the cut list. A Check that is
 * already something else keeps its status and its reason.
 */
export function partialForCapped(res: Result, reason: string): void {
  if (res.status === StatusCompleted) {
    res.status = StatusPartial;
    res.reasonCode = findingsCut;
    res.reason = reason;
  }
}

/**
 * cutLocations keeps the first maxLocations locations of a Finding. It says
 * how many it left out in words for the Finding's message ("" when none).
 */
export function cutLocations(locations: Location[]): {
  kept: Location[];
  note: string;
} {
  if (locations.length <= maxLocations) {
    return { kept: locations, note: "" };
  }
  const left = locations.length - maxLocations;
  return {
    kept: locations.slice(0, maxLocations),
    note: `The Finding lists the first ${String(maxLocations)} of ${String(locations.length)} files; ${String(left)} are left out.`,
  };
}

/**
 * joinUpToSize joins shown parts with a separator and stops before the text
 * would pass maxBytes (UTF-8). It cuts between parts only, so a part is never
 * split.
 */
export function joinUpToSize(
  parts: readonly string[],
  separator: string,
  maxBytes: number,
): string {
  const out: string[] = [];
  let size = 0;
  for (const part of parts) {
    const add =
      Buffer.byteLength(part) +
      (out.length > 0 ? Buffer.byteLength(separator) : 0);
    if (size + add > maxBytes) {
      break;
    }
    out.push(part);
    size += add;
  }
  return out.join(separator);
}
