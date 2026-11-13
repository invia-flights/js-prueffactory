// The compose sets repository.compose validates, from the compose files of
// the project root. The base pair is the one Discovery defines
// (composeFileSet): the base file with its override file is what `docker
// compose` loads without a file flag.
import { composeFileSet, type Project } from "../discovery/discovery.ts";
import { compareBytes } from "../gocompat/strings.ts";

/** ComposeSet is the files one `docker compose` run reads together. */
export interface ComposeSet {
  /** files are project-relative, in the order compose merges them. */
  files: string[];
}

/**
 * composeSets returns the default set, the base file with its override file,
 * and a set for every other compose file of the project root: the base file
 * and that file, so that a file that only adds to the base file is judged as
 * compose loads it. Without a base file such a file is a set of its own. The
 * other sets are in the order of their file names, after the default set.
 */
export function composeSets(p: Project): ComposeSet[] {
  const names: string[] = [];
  for (const f of p.files) {
    if (!f.path.includes("/")) {
      names.push(f.path);
    }
  }
  const roles = composeFileSet(names);
  const sets: ComposeSet[] = [];
  if (roles.base !== null) {
    sets.push({
      files:
        roles.override === null ? [roles.base] : [roles.base, roles.override],
    });
  }
  const others = [...roles.additive, ...roles.ignored];
  others.sort(compareBytes);
  for (const name of others) {
    sets.push({ files: roles.base === null ? [name] : [roles.base, name] });
  }
  return sets;
}
