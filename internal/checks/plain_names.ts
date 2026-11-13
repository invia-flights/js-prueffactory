// File names that a tool does not read literally (spec 19, ticket 22,
// finding P17). The file that a developer committed is the file a Check
// examines, whatever its name. Two tools read some names as something else:
//
// - Redocly CLI expands an argument that holds a glob character as a glob
//   pattern. `redocly lint api[v1].yaml` lints `apiv.yaml` and `api1.yaml`,
//   and the committed file when no such file exists is "no APIs". Seen with
//   the pinned 2.70.0.
// - Helm reads `-f` (`--values`) as a comma-separated list in CSV form.
//   `-f charts/web,api/values-prod.yaml` opens `charts/web`, and a double
//   quote in the path is a parse error. Seen with the pinned 3.22.1. The
//   chart folder as an argument and `helm lint` read the path literally.
//
// What each Check does about it is next to its code: api.lint hands Redocly
// a plain-named copy in its tree of links to the Snapshot (plainName), and
// repository.helm and repository.kubernetes write the path of a values file
// as one CSV field (csvField).
import { base, dir } from "../gocompat/path.ts";

// Redocly's `glob.hasMagic`: the characters of a pattern, the comma that
// separates the alternatives of a brace, and the `(` after `!`, `@` or `+`
// that opens an extended pattern (`*(` and `?(` hold a glob character).
const needsPlain = /[*?[\]{},]|[!@+]\(/;

/**
 * needsPlainName says that Redocly may read a file name as a pattern, or
 * that a name with a comma is not read as one name: the name of the file, as
 * the last element of its path.
 */
export function needsPlainName(name: string): boolean {
  return needsPlain.test(name);
}

/**
 * plainName is a name for the file at a project-relative path that holds no
 * character a tool reads as a pattern, keeps the extension of the file
 * (Redocly reads a JSON file and a YAML file by it) and is not the name of
 * any file that is in the folder already. n is a number that is different
 * for every file of one Run, so that two files with names that differ only
 * in a glob character get two names.
 */
export function plainName(
  path: string,
  n: number,
  files: ReadonlySet<string>,
): string {
  const name = base(path);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  const safeExt = /^\.[A-Za-z0-9]{1,8}$/.test(ext) ? ext : "";
  const folder = dir(path);
  for (let k = n; ; k++) {
    const candidate = `jspf-file-${String(k)}${safeExt}`;
    if (!files.has(folder === "." ? candidate : folder + "/" + candidate)) {
      return candidate;
    }
  }
}

/**
 * csvField writes a path as the one field that Helm's `-f` flag reads from a
 * list: the flag is a CSV list, so a path with a comma, a double quote or a line
 * break is put in double quotes with each quote doubled, and every other
 * path is unchanged.
 */
export function csvField(path: string): string {
  return /[,"\r\n]/.test(path) ? '"' + path.replaceAll('"', '""') + '"' : path;
}
