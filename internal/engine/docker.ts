// The Preparation phase (Go: docker.go).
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

/**
 * prepare is the Preparation phase for the Execution phase's containers: it
 * pulls the pinned images, streams the Snapshot into a run-owned volume as a
 * tar stream, and creates the Run's internal network.
 * It does nothing when no planned Check needs a container.
 */
export async function prepare(r: RunState, signal: AbortSignal): Promise<void> {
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
    return;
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
  if (workImage !== "") {
    await makeWorkingCopy(r, signal, workImage);
  }
  r.network = await drv.createNetwork(signal, "net", true);
  await prepareToolset(r, signal);
  await prepareAdvisoryDB(r, signal);
  await prepareKubernetesSchemas(r, signal);
  // The Execution phase starts here: its first step proves the network is closed.
  await probeIsolation(r, signal);
  r.dockerReady = true;
}
