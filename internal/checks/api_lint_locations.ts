// Where a Redocly problem is (spec 19, ticket 18, finding P6). Redocly prints
// the file of each location as `source.ref`, relative to the folder it runs
// in. api.lint runs it in the folder of the entry file, so a problem in a file
// that the entry file reaches with `$ref` names that file, and its line is a
// line of that file. A reference is believed only when it is a relative path
// that stays inside the Snapshot and names a regular file of it; any other
// reference puts the Finding at the entry file without a line, so that no
// location is invented.
import { dir, join } from "../gocompat/path.ts";
import type { Input } from "./input.ts";
import { plainFileSize } from "./readcap.ts";

/**
 * RefPlace is where a reference puts a problem: in the entry file, at the
 * line Redocly gives, in another file of the project at its line, or
 * nowhere that can be believed.
 */
export type RefPlace =
  { kind: "entry" } | { kind: "file"; path: string } | { kind: "unknown" };

/** projectFiles is the set of the paths of the files of the project. */
export function projectFiles(input: Input): ReadonlySet<string> {
  let files = filesOf.get(input);
  if (files === undefined) {
    files = new Set(input.project.files.map((f) => f.path));
    filesOf.set(input, files);
  }
  return files;
}

const filesOf = new WeakMap<Input, ReadonlySet<string>>();

// A control character in a reference is never part of a location that is
// shown: the Report holds no raw text of the tool in a path.
// eslint-disable-next-line no-control-regex -- that is what is looked for
const controlCharacter = /[\u0000-\u001f\u007f]/;

/**
 * placeOfRef says where the reference of a location puts a problem of the
 * entry file at entryPath, which Redocly was given under the name
 * entryName (the plain name of a copy, or the name of the file itself).
 */
export function placeOfRef(
  input: Input,
  entryPath: string,
  entryName: string,
  ref: string,
): RefPlace {
  if (ref === "" || ref.startsWith("/") || controlCharacter.test(ref)) {
    return { kind: "unknown" };
  }
  const folder = dir(entryPath);
  const resolved = join(folder, ref);
  if (resolved === ".." || resolved.startsWith("../") || resolved === ".") {
    return { kind: "unknown" };
  }
  if (resolved === join(folder, entryName)) {
    return { kind: "entry" };
  }
  if (!projectFiles(input).has(resolved) || !isRegular(input, resolved)) {
    return { kind: "unknown" };
  }
  return resolved === entryPath
    ? { kind: "entry" }
    : { kind: "file", path: resolved };
}

/**
 * isRegular says whether the path of a file of the project is a regular
 * file in the Snapshot, by the rules of the guarded reader: a link and a
 * special file are not.
 */
function isRegular(input: Input, rel: string): boolean {
  return plainFileSize(input.project.root, rel) !== undefined;
}
