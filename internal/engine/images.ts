// The images of the Preparation phase (spec 16, "Images"). Each image is
// pulled on its own, with up to three attempts, so that one image that a
// registry does not give costs only the executions that need it.
import { contextError } from "../docker/common.ts";
import { PullFailed } from "../docker/driver.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { StatusInfrastructureError } from "../resultset/types.ts";
import { newArtifact } from "../resultset/zero.ts";
import { type ExecResult, execResult, newExec, strPtr } from "./execution.ts";
import type { Planned } from "./plan.ts";
import { runnable } from "./plan.ts";
import type { RunState } from "./engine.ts";

/** pullAttempts is how many times an image is pulled before it is given up. */
const pullAttempts = 3;

/** ImageOutcome says which images the Preparation phase has and which it could not pull. */
export interface ImageOutcome {
  /** pulled are the references that are present, in the order they were asked for. */
  pulled: string[];
  /** firstFailure is why the first image that failed could not be pulled, or null. */
  firstFailure: Error | null;
}

/** aborted reads signal.aborted anew (TypeScript keeps a narrowing across awaits). */
const aborted = (signal: AbortSignal): boolean => signal.aborted;

/** waitFor waits for ms milliseconds, or until the signal ends. */
function waitFor(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * pullImages pulls every reference, each on its own. An attempt that fails is
 * repeated after the waits of the limits table (2 and 10 seconds), unless the
 * daemon says that the image does not exist or that access is denied. An image
 * that is still missing after its attempts goes into r.pullFailures with the
 * daemon's last line; the others go on. It throws only when the signal ends.
 */
export async function pullImages(
  r: RunState,
  signal: AbortSignal,
  refs: readonly string[],
): Promise<ImageOutcome> {
  const drv = r.cfg.docker;
  if (drv === null) {
    throw new Error("no Docker driver is configured");
  }
  const waits = [r.limits.pullRetryFirstMs, r.limits.pullRetrySecondMs];
  const out: ImageOutcome = { pulled: [], firstFailure: null };
  for (const ref of refs) {
    r.log.print(`preparing image ${ref}`);
    for (let attempt = 1; ; attempt++) {
      try {
        await drv.pull(signal, ref);
        out.pulled.push(ref);
        break;
      } catch (err) {
        if (signal.aborted) {
          throw contextError(signal);
        }
        const line = err instanceof PullFailed ? err.line : errorMessage(err);
        const again =
          attempt < pullAttempts &&
          !(err instanceof PullFailed && err.permanent);
        if (again) {
          const wait = waits[attempt - 1] ?? 0;
          r.log.print(
            `pulling image ${ref} failed; trying again in ${String(wait / 1000)} s`,
          );
          await waitFor(signal, wait);
          if (aborted(signal)) {
            throw contextError(signal);
          }
          continue;
        }
        r.pullFailures.set(ref, line);
        out.firstFailure ??= err instanceof Error ? err : new Error(line);
        // The registry's line is project-adjacent text: it goes into the
        // artifact image-pull.txt, where the redaction of the Report reaches
        // it, and not into a progress line.
        r.log.print(`image ${ref} could not be pulled`);
        break;
      }
    }
  }
  return out;
}

/**
 * failedImage is the first image that the execution needs and that could not
 * be pulled, or undefined.
 */
export function failedImage(r: RunState, p: Planned): string | undefined {
  if (!runnable(p)) {
    return undefined;
  }
  return (p.check.images?.(p.context) ?? []).find((ref) =>
    r.pullFailures.has(ref),
  );
}

/** maxPullLineBytes is the cap of the daemon's line kept as Evidence. */
const maxPullLineBytes = 4096;

/**
 * imagePullFailed is the result of an execution whose image could not be
 * pulled: an infrastructure error that names the image, and the daemon's last
 * line as an artifact of the execution. The reason holds only the reference
 * that the tool pinned; the line is text of the registry, so it goes where the
 * redaction of the Report reaches it, like any other tool text.
 */
export function imagePullFailed(
  r: RunState,
  p: Planned,
  ref: string,
): ExecResult {
  const reason = `the image ${ref} could not be pulled`;
  r.log.print(`not running ${p.entry.id} in ${p.context.id}: ${reason}`);
  const e = newExec(p);
  e.status = StatusInfrastructureError;
  e.reason_code = strPtr("image_pull_failed");
  e.reason = strPtr(reason);
  const line = r.pullFailures.get(ref) ?? "";
  const artifact = newArtifact({
    id: `${p.key}-a1`,
    path: `artifacts/${p.entry.id}/${p.context.id}/image-pull.txt`,
    media_type: "text/plain; charset=utf-8",
    check_id: p.entry.id,
    content: Buffer.from(`${line}\n`),
    maxBytes: maxPullLineBytes,
  });
  e.artifact_ids.push(artifact.id);
  return execResult(p, e, { artifacts: [artifact] });
}
