// The one rule for the name of a Dockerfile. Discovery (the Node version of a
// package) and the repository Checks (repository.dockerfile, the target
// index) both ask it, so that a file counts as a Dockerfile for both or for
// neither.
import { toLower } from "../gocompat/strings.ts";

const dockerfileNames = ["Dockerfile", "Containerfile"];

/**
 * notDockerfileSuffixes are the last parts of a name such as `Dockerfile.md`
 * that mark another kind of file: an ignore file, prose, a backup or a
 * template.
 */
const notDockerfileSuffixes = new Set([
  "dockerignore",
  "md",
  "txt",
  "bak",
  "orig",
  "tmp",
  "swp",
  "j2",
  "tmpl",
  "tpl",
  "erb",
  "in",
]);

/**
 * dockerfileName says whether a file name can be a Dockerfile: `Dockerfile`
 * or `Containerfile`, one of those followed by `.`, `-` or `_` and a suffix
 * that marks no other kind of file, or a name that ends in `.dockerfile`. The
 * first instruction of the file decides the rest (dockerfileTargets).
 */
export function dockerfileName(name: string): boolean {
  if (
    name.length > ".dockerfile".length &&
    toLower(name).endsWith(".dockerfile")
  ) {
    return true;
  }
  for (const stem of dockerfileNames) {
    if (name === stem) {
      return true;
    }
    if (name.length <= stem.length + 1 || !name.startsWith(stem)) {
      continue;
    }
    const sep = name.charAt(stem.length);
    if (sep !== "." && sep !== "-" && sep !== "_") {
      continue;
    }
    // The suffix is all that follows the separator; its last dotted part
    // counts too, so that `Dockerfile.prod.bak` is refused like `Dockerfile.bak`.
    const suffix = toLower(name.slice(stem.length + 1));
    const last = suffix.slice(suffix.lastIndexOf(".") + 1);
    return (
      !notDockerfileSuffixes.has(suffix) && !notDockerfileSuffixes.has(last)
    );
  }
  return false;
}
