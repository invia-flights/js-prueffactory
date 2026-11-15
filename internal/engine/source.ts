// The Snapshot and the final re-hash of the Original (Go: source.go).
import { mkdtempSync } from "node:fs";
import { hostname } from "node:os";

import { join } from "../gocompat/path.ts";
import { pathError } from "../gocompat/os.ts";
import { withDeadline } from "../gocompat/context.ts";
import {
  AbortedError,
  type Comparison,
  type Options,
  type Snapshot,
  take,
  TooLargeError,
} from "../snapshot/snapshot.ts";
import { milliseconds, minute } from "../gocompat/time.ts";
import type { Scope } from "../docker/driver.ts";
import { ownProcessStart, processNamespace } from "../docker/procid.ts";
import { writeOwnerFile } from "../docker/tempfolders.ts";
import type { RunState } from "./engine.ts";
import { ExpectedFailure } from "../failure/failure.ts";
import { errorMessage } from "../gocompat/errors.ts";

/**
 * ErrInterruptedBeforeTheRun is thrown when an interrupt ended the Snapshot
 * copy: the Run did not start, and no Report was written.
 */
export const ErrInterruptedBeforeTheRun = new Error(
  "interrupted before the Run started, no Report was written",
);

// ownerScope is what the owner file of the Run says: the scope of its Docker
// resources, so that both are judged alike. A Run without a Driver states the
// same fields from its own process.
function ownerScope(r: RunState): Scope {
  if (r.cfg.docker !== null) {
    return r.cfg.docker.scope;
  }
  return {
    runID: r.cfg.runID,
    host: hostname(),
    pid: process.pid,
    pidStart: ownProcessStart(),
    pidNamespace: processNamespace(),
    deadline: new Date(
      r.cfg.start.getTime() + milliseconds(r.cfg.budget + 10n * minute),
    ),
  };
}

function snapshotOptions(r: RunState): Options {
  return r.cfg.excludeFromSnapshot === ""
    ? {}
    : { excludeAbs: [r.cfg.excludeFromSnapshot] };
}

/**
 * takeSnapshot copies the Original into a new host-side temporary folder. The
 * copy counts against the Budget and ends with it, not with the reserve for
 * the Report: a Budget shorter than the reserve still lets the copy finish,
 * and the Checks are then budget_exhausted as before. A project above the limit of the limits table is refused
 * before a byte is copied.
 */
export async function takeSnapshot(
  r: RunState,
  signal: AbortSignal,
): Promise<Snapshot> {
  await readGitState(r, signal);
  const prefix = `jspf-${r.cfg.runID}-`;
  let dir: string;
  try {
    dir = mkdtempSync(join(r.cfg.tempDir, prefix));
  } catch (err) {
    throw new ExpectedFailure(
      "cannot create the temporary folder for the Snapshot: " +
        pathError("mkdirtemp", join(r.cfg.tempDir, prefix + "*"), err).message,
      { cause: err },
    );
  }
  r.tmpDir = dir;
  // Before the first project file: a Run that dies from here on leaves a
  // folder that the sweep of a later Run can judge.
  try {
    writeOwnerFile(dir, ownerScope(r));
  } catch (err) {
    throw new Error(
      "cannot write the owner file into the temporary folder " +
        dir +
        ": " +
        errorMessage(err),
      { cause: err },
    );
  }
  let snap: Snapshot;
  const budget = withDeadline(
    signal,
    r.cfg.startMono + milliseconds(r.cfg.budget),
  );
  try {
    snap = await take(r.cfg.original, join(dir, "snapshot"), {
      ...snapshotOptions(r),
      signal: budget.signal,
      maxBytes: r.limits.snapshotMaxBytes,
    });
  } catch (err) {
    if (err instanceof AbortedError) {
      // The Run's own signal wins over the Budget: an interrupt is an
      // interrupt even when the Budget ended in the same moment.
      throw signal.aborted
        ? ErrInterruptedBeforeTheRun
        : new ExpectedFailure("the Budget ended while the project was copied", {
            cause: err,
          });
    }
    if (err instanceof TooLargeError) {
      throw err;
    }
    throw new ExpectedFailure(
      "cannot take the Snapshot: " + errorMessage(err),
      {
        cause: err,
      },
    );
  } finally {
    budget.cancel();
  }
  r.snap = snap;
  for (const l of snap.limitations) {
    r.snapLimits.push({
      reason_code: l.code,
      message: l.message,
      check_id: null,
      path: l.path,
    });
  }
  r.log.print(
    `snapshot taken: ${String(snap.fileCount)} files, ${snap.algorithm} ${snap.hash.slice(0, 12)}`,
  );
  return snap;
}

/**
 * readGitState records the commit and dirty state of the Original. It runs
 * before anything is written next to the Original, so an explicit report
 * folder inside it cannot show up as an untracked file.
 */
async function readGitState(r: RunState, signal: AbortSignal): Promise<void> {
  let state;
  try {
    state = await r.cfg.git.read(r.cfg.original, signal);
  } catch (err) {
    r.log.print(
      `warning: cannot read the git state of the Original: ${errorMessage(err)}`,
    );
    r.snapLimits.push({
      reason_code: "git_state_unreadable",
      path: ".git",
      check_id: null,
      message:
        "the Original has a .git entry but no commit could be read from it: " +
        errorMessage(err),
    });
    return;
  }
  if (state === null) {
    return;
  }
  r.git = { commit: state.commit, dirty: state.dirty };
  r.log.print(`git: commit ${state.commit.slice(0, 12)}, ${state.dirty}`);
  if (state.note !== "") {
    r.snapLimits.push({
      reason_code: "git_dirty_state_not_read",
      path: ".git/config",
      check_id: null,
      message:
        "git was not run on the Original, so it is not known whether the working tree is dirty: " +
        state.note,
    });
  }
}

/**
 * verifyOriginal re-hashes the Original and records a mismatch. It never
 * changes the exit code, because the Checks ran on the Snapshot. An interrupt
 * that comes while it hashes stops it, and the Report says
 * `original_not_verified`. An interrupt that came before it began does not:
 * the Report of a cancelled Run still says whether the Original changed, and
 * a second interrupt is the way to skip that.
 */
export async function verifyOriginal(
  r: RunState,
  snap: Snapshot,
  signal: AbortSignal,
): Promise<void> {
  let found: Comparison;
  try {
    found = await snap.compare(r.cfg.original, {
      ...snapshotOptions(r),
      ...(signal.aborted ? {} : { signal }),
    });
  } catch (err) {
    const why =
      err instanceof AbortedError
        ? "the Run was interrupted"
        : errorMessage(err);
    r.log.print(`warning: cannot re-hash the Original: ${why}`);
    r.limitations.push({
      reason_code: "original_not_verified",
      message:
        "the Original could not be re-hashed at the end of the Run: " + why,
      check_id: null,
      path: null,
    });
    r.changed = [];
    r.unverified = true;
    return;
  }
  const { changed, unreadable } = found;
  if (unreadable.length > 0) notVerified(r, unreadable);
  r.changed = changed;
  if (changed.length === 0) {
    if (!r.unverified) r.log.print("the Original is unchanged");
    return;
  }
  r.log.print(
    `warning: the Original changed during the Run: ${changed.slice(0, 10).join(", ")}`,
  );
  r.limitations.push({
    reason_code: "original_changed",
    message: `${String(changed.length)} path(s) of the Original changed while the Run was in progress; the Checks ran on the Snapshot`,
    check_id: null,
    path: null,
  });
}

/**
 * notVerified records that the final comparison could not list some folders:
 * what lies below them was not compared, so the Report must not say that the
 * Original is unchanged. The first folder is the Limitation's path (the
 * project's own text, which the Report marks as such); the message holds only
 * the count.
 */
function notVerified(r: RunState, unreadable: readonly string[]): void {
  const first = unreadable[0] ?? ".";
  const root = first === ".";
  const count = String(unreadable.length);
  r.log.print(
    `warning: the Original could not be fully re-hashed: ${count} folder(s) could not be read`,
  );
  r.limitations.push({
    reason_code: "original_not_verified",
    message: root
      ? "the project folder could not be read at the end of the Run, so the Original was not compared"
      : `${count} folder(s) of the Original could not be read at the end of the Run, so what lies below them was not compared (the first is the path)`,
    check_id: null,
    path: root ? null : first,
  });
  r.unverified = true;
}
