// This file selects the files the repository.dockerfile, repository.shell and
// api.lint Checks examine. Selection works on the Snapshot's file list and on
// the first bytes of files, never on Docker or project code. Paths are
// literal project-relative paths and are never expanded as globs.
import type { File, Project } from "../discovery/discovery.ts";
import { BuildOutput, TestData } from "../discovery/discovery.ts";
import { base, ext } from "../gocompat/path.ts";
import { toLower } from "../gocompat/strings.ts";
import { readGuarded } from "./readcap.ts";
import { targetIndex } from "./target_index.ts";

export { shebangShell } from "./shebang.ts";

/**
 * candidates returns the project files a repository Check may look at: not
 * Test data, not Build output (only security.secrets and quality.size examine
 * it, see file_class_table.ts) and not below node_modules.
 */
export function candidates(p: Project): File[] {
  return p.files.filter(
    (f) =>
      f.class !== TestData && f.class !== BuildOutput && !inNodeModules(f.path),
  );
}

export function inNodeModules(rel: string): boolean {
  return rel.split("/").includes("node_modules");
}

/**
 * readRegular reads at most n bytes of a regular file of the Snapshot (Go:
 * openRegular and a limited read). A symbolic link or any other special
 * file, and a file that cannot be read, give undefined, so nothing outside
 * the Snapshot is read.
 */
export function readRegular(
  root: string,
  rel: string,
  n: number,
): Uint8Array | undefined {
  const r = readGuarded(root, rel, { limit: n, over: "truncate" });
  return r.kind === "ok" ? r.data : undefined;
}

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

/**
 * dockerfileTargets returns the files with a Dockerfile name (dockerfileName)
 * whose first instruction is FROM (the target index asks it, reading a capped
 * prefix of the file), in path order.
 */
export function dockerfileTargets(p: Project): string[] {
  const index = targetIndex(p);
  const out: string[] = [];
  for (const f of candidates(p)) {
    if (dockerfileName(base(f.path)) && index.isDockerfile(f.path)) {
      out.push(f.path);
    }
  }
  return out;
}

/** DockerfileRefusal is a file with a Dockerfile name that the tool did not take for one, for a reason it names. */
export interface DockerfileRefusal {
  path: string;
  cause: "binary" | "head_too_long";
}

/**
 * dockerfileRefusals returns the files with a Dockerfile name that are no
 * target because they hold a NUL byte ("binary") or have no instruction in
 * their first dockerfileHeadBytes ("head_too_long"), in path order. A file
 * whose first instruction is another one, and a file that cannot be read, are
 * not named: they are no Dockerfile by the rule.
 */
export function dockerfileRefusals(p: Project): DockerfileRefusal[] {
  const index = targetIndex(p);
  const out: DockerfileRefusal[] = [];
  for (const f of candidates(p)) {
    if (!dockerfileName(base(f.path))) {
      continue;
    }
    const head = index.dockerfileHead(f.path);
    if (head === "binary" || head === "head_too_long") {
      out.push({ path: f.path, cause: head });
    }
  }
  return out;
}

/** ShellTarget is a shell script and the dialect ShellCheck reads it as. */
export interface ShellTarget {
  path: string;
  dialect: string;
}

/**
 * shellTargets returns `*.sh` and `*.bash` files, unless their shebang names
 * an interpreter ShellCheck does not read (zsh, fish, node, python ...), and
 * every other file whose shebang names sh, bash, dash or ksh, directly or
 * through env. The dialect comes from the shebang, then from the extension.
 */
export function shellTargets(p: Project): ShellTarget[] {
  const index = targetIndex(p);
  const out: ShellTarget[] = [];
  for (const f of candidates(p)) {
    const interpreter = index.interpreter(f.path);
    const fromShebang = index.shebang(f.path);
    let byExt = "";
    switch (ext(f.path)) {
      case ".sh":
        byExt = "sh";
        break;
      case ".bash":
        byExt = "bash";
        break;
    }
    // A script named for a shell that asks for another interpreter is no
    // shell script; without a shebang the extension decides.
    const chosen = fromShebang !== "" || (byExt !== "" && interpreter === "");
    if (!chosen) {
      continue;
    }
    out.push({
      path: f.path,
      dialect: fromShebang !== "" ? fromShebang : byExt,
    });
  }
  return out;
}

/** OpenAPITarget is an OpenAPI or Swagger description file. */
export interface OpenAPITarget {
  path: string;
  /**
   * remoteRef says the file has a `$ref` to an http or https URL, which
   * cannot be fetched during the Execution phase.
   */
  remoteRef: boolean;
}

/**
 * openAPITargets returns YAML and JSON files with a top-level `openapi` or
 * `swagger` key. Such a file that nests deeper than the depth guard allows is
 * no target: its path goes to tooDeep. A file over the read cap is not read:
 * its path goes to tooLarge. The answers come from the target index.
 */
export function openAPITargets(
  p: Project,
  tooDeep: string[] = [],
  tooLarge: string[] = [],
): OpenAPITarget[] {
  const index = targetIndex(p);
  const out: OpenAPITarget[] = [];
  for (const f of candidates(p)) {
    const e = ext(f.path);
    if (e !== ".yaml" && e !== ".yml" && e !== ".json") {
      continue;
    }
    const facts = index.file(f.path);
    if (facts.kind === "too_large") {
      tooLarge.push(f.path);
      continue;
    }
    if (facts.kind !== "read" || facts.openAPI === null) {
      continue;
    }
    if (facts.tooDeep) {
      tooDeep.push(f.path);
      continue;
    }
    out.push({ path: f.path, remoteRef: facts.openAPI.remoteRef });
  }
  return out;
}
