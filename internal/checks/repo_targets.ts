// This file selects the files the repository.dockerfile, repository.shell and
// api.lint Checks examine. Selection works on the Snapshot's file list and on
// the first bytes of files, never on Docker or project code. Paths are
// literal project-relative paths and are never expanded as globs.
import { join } from "node:path";

import type { File, Project } from "../discovery/discovery.ts";
import { TestData } from "../discovery/discovery.ts";
import { base, ext } from "../gocompat/path.ts";
import { readRegular as readSafely } from "../safefile/safefile.ts";
import { targetIndex } from "./target_index.ts";

export { shebangShell } from "./shebang.ts";

/**
 * candidates returns the project files a repository Check may look at: not
 * Test data and not below node_modules.
 */
export function candidates(p: Project): File[] {
  return p.files.filter((f) => f.class !== TestData && !inNodeModules(f.path));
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
  const r = readSafely(join(root, rel), { limit: n, over: "truncate" });
  return r.kind === "ok" ? r.data : undefined;
}

/**
 * dockerfileTargets returns `Dockerfile`, `Dockerfile.*` and `*.Dockerfile`
 * files, in path order.
 */
export function dockerfileTargets(p: Project): string[] {
  const out: string[] = [];
  for (const f of candidates(p)) {
    const name = base(f.path);
    if (
      name === "Dockerfile" ||
      name.startsWith("Dockerfile.") ||
      name.endsWith(".Dockerfile")
    ) {
      out.push(f.path);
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
 * shellTargets returns `*.sh` and `*.bash` files and files with an sh or bash
 * shebang. The dialect comes from the shebang, then from the extension.
 */
export function shellTargets(p: Project): ShellTarget[] {
  const out: ShellTarget[] = [];
  for (const f of candidates(p)) {
    const fromShebang = targetIndex(p).shebang(f.path);
    let byExt = "";
    switch (ext(f.path)) {
      case ".sh":
        byExt = "sh";
        break;
      case ".bash":
        byExt = "bash";
        break;
    }
    const chosen =
      byExt !== "" || fromShebang === "sh" || fromShebang === "bash";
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
