// The Inventory step of a Run: the Inventory's file hashes (spec 25, ticket 16).
import { inventoryFileHashes } from "../checks/inventory_hashes.ts";
import type { Project } from "../discovery/discovery.ts";
import { appendAll } from "../gocompat/append.ts";
import type { RunState } from "./engine.ts";
import { probedTestFilesOf } from "./testcode.ts";

/**
 * recordFileHashes hashes the test, config and manifest files of the Snapshot
 * for the Inventory. It is a step of the Run and no Check's work, so it runs
 * for every Selection, and it runs after the Checks, when the test file probes
 * have finished and the files the test runners load count as Test code. It
 * must run before the Snapshot copy is removed. A Run that was interrupted
 * writes none.
 */
export async function recordFileHashes(
  r: RunState,
  signal: AbortSignal,
  snapshotDir: string,
  proj: Project,
): Promise<void> {
  // signal.aborted is read through a function: TypeScript keeps the narrowing
  // of the first read across the awaits below.
  const ended = (): boolean => signal.aborted;
  if (ended()) {
    return;
  }
  const view = proj.withTestFiles(probedTestFilesOf(r, proj));
  try {
    const got = await inventoryFileHashes(signal, view, snapshotDir);
    r.fileHashes = got.hashes;
    appendAll(r.limitations, got.limitations);
  } catch (err) {
    if (!ended()) {
      throw err;
    }
  }
}
