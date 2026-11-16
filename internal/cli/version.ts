// The `version` command: the line that says which build runs.
import type { Producer } from "../resultset/types.ts";

/**
 * versionLine is the one line `js-prueffactory version` and `--version` print:
 * the name, the version and the commit the tarball was packed from, each
 * separated by one space, and a newline. A build run from the sources has no
 * commit stamp, so the word `source` stands in its place. A build packed with
 * `--allow-dirty` from a tree with uncommitted changes ends the line with a
 * fourth field, the word `dirty`; a clean build has three fields. The README
 * states the order; a script splits the line at spaces.
 */
export function versionLine(p: Producer): string {
  const dirty = p.vcs_dirty ? " dirty" : "";
  return `${p.name} ${p.version} ${p.vcs_revision ?? "source"}${dirty}\n`;
}
