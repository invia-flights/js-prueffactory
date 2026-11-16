// The scan of the project's files for targets, before the Checks are asked
// whether they apply (spec 15, ticket 09). The applicability functions are
// synchronous, and a project of many files makes them work for seconds without
// a turn of the event loop: an interrupt would wait for them. The scan asks the
// target index the questions they will ask, file by file, so that the index
// holds the answers and the Checks only look them up.
import type { Project } from "../discovery/discovery.ts";
import { base } from "../gocompat/path.ts";
import { scanKustomize } from "./kustomize.ts";
import { examinesFileClass } from "./file_class_table.ts";
import { dockerfileName, inNodeModules } from "./repo_targets.ts";
import { structuredKindOf } from "./structured_parse.ts";
import { targetIndex } from "./target_index.ts";
import { Turns } from "./turns.ts";

/**
 * scanTargets reads and analyses every JSON and YAML file outside
 * node_modules, reads the shebang of every file the repository Checks look at
 * and the first instruction of every file with a Dockerfile name. It gives the event loop a turn at least every 50 ms and rejects as a
 * Docker call does for a signal that has ended ("context canceled" or "context
 * deadline exceeded") as soon as the signal has ended. The index keeps what it
 * found until the Run ends.
 */
export async function scanTargets(
  p: Project,
  signal: AbortSignal,
): Promise<void> {
  const index = targetIndex(p);
  const turns = new Turns(signal);
  for (const f of p.files) {
    await turns.next();
    if (structuredKindOf(f.path) !== "none" && !inNodeModules(f.path)) {
      index.file(f.path);
    }
  }
  for (const f of p.files) {
    await turns.next();
    // The files the shell and Dockerfile Checks may look at.
    if (
      inNodeModules(f.path) ||
      !(
        examinesFileClass("repository.shell", f.class) ||
        examinesFileClass("repository.dockerfile", f.class)
      )
    ) {
      continue;
    }
    index.interpreter(f.path);
    if (dockerfileName(base(f.path))) {
      index.isDockerfile(f.path);
    }
  }
  await scanKustomize(p, turns);
}
