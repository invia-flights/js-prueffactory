// The way a Check hands a long list of project files to a command line tool of
// the toolset (spec 15, ticket 16; Q8, L16). One argument per file would put
// the length of the `docker create` line, and of the command inside the
// container, in the project's hands: with 25,000 files a container fails with
// "argument list too long". The list is a file of the container's /jspf that
// holds paths only; js/file-list-tool.js starts the tool with the names
// appended to the tool's own arguments, as a shell would. The file lives in
// the container and goes with it. A helper that already receives its list in a
// document of its own, such as js/depcruise.js, runs the tool through
// js/file-list-tool.js itself and needs only fileListHelper beside it.
import { readFileSync } from "node:fs";

import type { File } from "../docker/driver.ts";

const fileListToolScript = readFileSync(
  new URL("js/file-list-tool.js", import.meta.url),
);

/** fileListToolPath is where the helper is in the container. */
export const fileListToolPath = "/jspf/file-list-tool.js";

/** fileListHelper is the helper as a file of a container. */
export const fileListHelper: File = {
  path: fileListToolPath,
  mode: 0o644,
  content: fileListToolScript,
};

/**
 * fileListFiles are the files of a container that runs a tool on a list of
 * files: the helper and the list, a JSON array of the names, at listPath.
 */
export function fileListFiles(
  listPath: string,
  names: readonly string[],
): File[] {
  return [
    fileListHelper,
    {
      path: listPath,
      mode: 0o644,
      content: Buffer.from(JSON.stringify(names)),
    },
  ];
}

/**
 * fileListCommand is the command that runs the tool script with its leading
 * arguments, and the names of the list at listPath after them. The command's
 * length does not depend on the number of names.
 */
export function fileListCommand(
  listPath: string,
  toolScript: string,
  leading: readonly string[],
): string[] {
  return ["node", fileListToolPath, listPath, toolScript, ...leading];
}
