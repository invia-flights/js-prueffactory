// The Preparation phase (Go: docker.go), in two parts: what the secret scan
// needs, and the rest, which starts when the scan has ended.
import { sortStrings } from "../gocompat/strings.ts";
import type { RunState } from "./engine.ts";
import { probeIsolation } from "./isolation.ts";
import { prepareKubernetesSchemas } from "./kubernetesschemas.ts";
import { runnable } from "./plan.ts";
import { serviceImages } from "./services.ts";
import { prepareAdvisoryDB } from "./advisorydb.ts";
import { prepareToolset } from "./toolset.ts";
import { makeWorkingCopy } from "./workingcopy.ts";
import { pullImages } from "./images.ts";
import { errorMessage } from "../gocompat/errors.ts";

/** FirstPart is what the first part of the Preparation phase hands to the second. */
export interface FirstPart {
  /** workImage is the pulled image the Working copy is made with, or "" for no Working copy. */
  workImage: string;
}

/**
 * prepareForTheScan is the first part of the Preparation phase, the part the
 * secret scan needs: it pulls the pinned images, streams the Snapshot into a
 * run-owned volume as a tar stream, creates the Run's internal network and
 * proves that it is closed. It returns null, having done nothing, when no
 * planned Check needs a container.
 *
 * Nothing here runs a Check, and nothing puts the text of a project or of a
 * tool into the Report but the daemon's lines about a pull. Every step that
 * can (the Working copy, the toolset, the advisory database, the Kubernetes
 * schemas) is in prepareTheRest, which starts after the secret scan ended, so
 * that every value the scan finds is known before they write.
 */
export async function prepareForTheScan(
  r: RunState,
  signal: AbortSignal,
): Promise<FirstPart | null> {
  const images = new Set<string>();
  // the images of the Checks that use the Working copy: it is made with one of them
  const workImages = new Set<string>();
  for (const p of r.planned) {
    if (!runnable(p)) {
      continue;
    }
    for (const img of p.check.images?.(p.context) ?? []) {
      images.add(img);
      if (p.check.usesWorkingCopy?.() === true) {
        workImages.add(img);
      }
    }
  }
  if (images.size === 0) {
    return null;
  }
  if (r.proj !== null) {
    for (const img of serviceImages(r.planned, r.proj)) {
      images.add(img);
    }
  }
  const refs = sortStrings([...images]);

  const drv = r.cfg.docker;
  const snap = r.snap;
  if (drv === null || snap === null) {
    throw new Error("no Docker driver is configured");
  }
  // An image that cannot be pulled costs the executions that need it. Only
  // when none could be pulled does the Preparation phase fail as a whole.
  const { pulled, firstFailure } = await pullImages(r, signal, refs);
  const present = new Set(pulled);
  const streamWith = pulled[0];
  if (streamWith === undefined) {
    throw firstFailure ?? new Error("no image could be pulled");
  }
  const workImage =
    sortStrings([...workImages].filter((i) => present.has(i)))[0] ?? "";
  r.log.print("streaming the Snapshot into a Docker volume");
  r.volume = await drv.createVolume(signal, "snapshot");
  try {
    await drv.putTar(signal, r.volume, streamWith, (w) => snap.writeTar(w));
  } catch (err) {
    throw new Error(
      `cannot stream the Snapshot into Docker: ${errorMessage(err)}`,
      {
        cause: err,
      },
    );
  }
  r.network = await drv.createNetwork(signal, "net", true);
  // The Execution phase starts here: its first step proves the network is
  // closed, before the first container, the scan's, runs on it.
  await probeIsolation(r, signal);
  return { workImage };
}

/**
 * prepareTheRest is the second part of the Preparation phase: the Working
 * copy, the toolset volume, the advisory database and the Kubernetes schemas.
 * It runs after the secret scan ended and before any other Check starts.
 */
export async function prepareTheRest(
  r: RunState,
  signal: AbortSignal,
  first: FirstPart,
): Promise<void> {
  if (first.workImage !== "") {
    await makeWorkingCopy(r, signal, first.workImage);
  }
  await prepareToolset(r, signal);
  await prepareAdvisoryDB(r, signal);
  await prepareKubernetesSchemas(r, signal);
  r.dockerReady = true;
}
