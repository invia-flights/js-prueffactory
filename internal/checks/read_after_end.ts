// The limit of a step that is needed most after the Check was stopped, such as
// the reading of a Suite's events (spec 17, ticket 08, finding T13). The step
// must not wait for the Check's own signal, which has ended by then, but it
// must not outlast the reserve for the Report either: after an interrupt the
// user waits for the end of the Run, and after the end of the Budget the CI
// job is killed when the reserve is over.
import { type Context, deadlineReason } from "../gocompat/context.ts";
import type { Input } from "./input.ts";

/**
 * afterEndLimit is the signal of a step that has `normalMs`, and at most
 * `afterInterruptMs` after the user's interrupt or `afterBudgetMs` after the
 * end of the Budget, whichever of the three ends first. The two later limits
 * count from the step's start when the Run was over already, and from the
 * moment the Run is over when that happens during the step. The signal ends
 * with a deadline reason. The caller cancels the Context when it is done.
 */
export function afterEndLimit(
  input: Input,
  normalMs: number,
  afterInterruptMs: number,
  afterBudgetMs: number,
): Context {
  const ctl = new AbortController();
  const timers: NodeJS.Timeout[] = [];
  const arm = (ms: number): void => {
    timers.push(
      setTimeout(() => {
        if (!ctl.signal.aborted) {
          ctl.abort(deadlineReason());
        }
      }, ms),
    );
  };
  const onEnd = (): void => {
    arm(input.endedBy() === "interrupt" ? afterInterruptMs : afterBudgetMs);
  };
  const sources = [input.runSignal, input.budgetSignal];
  const cancel = (): void => {
    for (const t of timers) {
      clearTimeout(t);
    }
    timers.length = 0;
    for (const s of sources) {
      s.removeEventListener("abort", onEnd);
    }
  };
  arm(normalMs);
  if (input.endedBy() !== null) {
    onEnd();
  }
  for (const s of sources) {
    s.addEventListener("abort", onEnd, { once: true });
  }
  ctl.signal.addEventListener("abort", cancel, { once: true });
  return { signal: ctl.signal, cancel };
}
