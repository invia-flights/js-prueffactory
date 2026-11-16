// A Check whose applicability function throws, for the tests of the guard
// around applicability (spec 15, ticket 01).
import type { TestContext } from "node:test";

import type { Context } from "../discovery/discovery.ts";
import { implementation } from "./check.ts";
import { registry } from "./registry.ts";

/** marker is text that no row of list-checks and no field of a Report may carry. */
export const marker = "MARKER-project-text-7f3a";

/** ThrowingCheck says how often the replaced Check was asked and run. */
export interface ThrowingCheck {
  asked: number;
  ran: number;
}

/** ordinaryError is a plain error whose message carries the marker. */
export function ordinaryError(): Error {
  return new Error(`cannot read ${marker}`);
}

function recurse(n: number): number {
  return recurse(n + 1) + 1;
}

/** stackOverflow is the RangeError that deep recursion throws. */
export function stackOverflow(): unknown {
  try {
    recurse(0);
  } catch (e) {
    return e;
  }
  throw new Error("the recursion did not overflow the stack");
}

/**
 * throwingApplicability replaces the implementation of one Check, for the
 * length of the test, with the same Check whose applicability function throws
 * what failure returns in the Contexts that where selects (every Context when
 * it is omitted). Its run function counts and returns a completed result.
 */
export function throwingApplicability(
  t: TestContext,
  id: string,
  failure: () => unknown,
  where: (c: Context) => boolean = () => true,
): ThrowingCheck {
  const original = implementation(id);
  if (original === undefined) {
    throw new Error(`${id} is not implemented`);
  }
  const count: ThrowingCheck = { asked: 0, ran: 0 };
  registry.set(id, {
    ...original,
    applicability(p, c) {
      count.asked++;
      if (where(c)) {
        throw failure();
      }
      return original.applicability(p, c);
    },
    run(signal, input) {
      count.ran++;
      return original.run(signal, input);
    },
  });
  t.after(() => {
    registry.set(id, original);
  });
  return count;
}
