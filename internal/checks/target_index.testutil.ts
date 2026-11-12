// A counter on the work of the target index, for the tests that show each
// YAML and JSON file is read and parsed once per Run (spec 15, P10).
import type { TestContext } from "node:test";

import { observeTargetIndex } from "./target_index.ts";

/** IndexWork is how often the index read and analysed each file, by absolute path. */
export interface IndexWork {
  reads: ReadonlyMap<string, number>;
  analyses: ReadonlyMap<string, number>;
}

/**
 * countIndexWork counts, until the test ends, what every target index reads
 * and analyses. Tests of one file run one after the other, so one observer is
 * enough.
 */
export function countIndexWork(t: TestContext): IndexWork {
  const reads = new Map<string, number>();
  const analyses = new Map<string, number>();
  const bump = (m: Map<string, number>, abs: string): void => {
    m.set(abs, (m.get(abs) ?? 0) + 1);
  };
  observeTargetIndex({
    read: (abs) => {
      bump(reads, abs);
    },
    analyse: (abs) => {
      bump(analyses, abs);
    },
  });
  t.after(() => {
    observeTargetIndex(null);
  });
  return { reads, analyses };
}

/** mostWork is the highest count of one file, or 0 when there is none. */
export function mostWork(m: ReadonlyMap<string, number>): number {
  let most = 0;
  for (const n of m.values()) {
    most = Math.max(most, n);
  }
  return most;
}
