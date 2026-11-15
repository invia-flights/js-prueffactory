// The `version` command: the line that says which build runs.
import type { Producer } from "../resultset/types.ts";

/**
 * versionLine is the one line `js-prueffactory version` and `--version` print:
 * the name, the version and the commit the tarball was packed from, each
 * separated by one space, and a newline. A build run from the sources has no
 * commit stamp, so the word `source` stands in its place. The README states
 * the order; a script splits the line at spaces.
 */
export function versionLine(p: Producer): string {
  return `${p.name} ${p.version} ${p.vcs_revision ?? "source"}\n`;
}
