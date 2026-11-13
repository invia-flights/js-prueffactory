import { readGuarded } from "../checks/readcap.ts";
import { join as joinPath } from "../gocompat/path.ts";
import { isWorkspaceMember } from "../lockfile/workspaces.ts";
import * as yaml from "../yamlv3/yaml.ts";
import { strTag } from "../yamlv3/resolve.ts";

// maxWorkspaceFileBytes is the size above which Discovery does not read a
// pnpm-workspace.yaml: the file holds a few globs.
export const maxWorkspaceFileBytes = 1 << 20;

// workspaceFileName is the file whose `packages` list names the members of a
// pnpm workspace.
export const workspaceFileName = "pnpm-workspace.yaml";

// tooLargeWorkspaceFile is the Limitation of a package that a
// pnpm-workspace.yaml in an enclosing folder may name, but that is over the
// cap and was not read.
export const tooLargeWorkspaceFile = {
  reason_code: "files_too_large_to_read",
  message:
    "a pnpm-workspace.yaml in a folder above this package is over 1 MiB and was not read, so js-prueffactory did not check whether this package is a member of that pnpm workspace",
} as const;

// PnpmMembership is what pnpmWorkspaceOf found for one package.
export interface PnpmMembership {
  // folder is the folder, relative to the project root and "." for the
  // root, whose pnpm-workspace.yaml names the package, or "" when none does.
  readonly folder: string;
  // skippedTooLarge is true when a pnpm-workspace.yaml above the package was
  // over the cap and was not read.
  readonly skippedTooLarge: boolean;
}

// PnpmWorkspaces reads the pnpm-workspace.yaml files of a project, each one
// once, and says which of them name a package.
export class PnpmWorkspaces {
  private readonly root: string;
  // patterns holds the globs of a folder's file; null for a folder without
  // one, with one that is not read or that names no packages; "too_large"
  // for one over the cap.
  private readonly files = new Map<
    string,
    readonly string[] | "too_large" | null
  >();

  constructor(root: string) {
    this.root = root;
  }

  // membership walks the folders above pkgPath, nearest first, and returns
  // the first whose pnpm-workspace.yaml has a glob that matches the package.
  membership(pkgPath: string): PnpmMembership {
    let skippedTooLarge = false;
    if (pkgPath === ".") return { folder: "", skippedTooLarge };
    const parts = pkgPath.split("/");
    for (let depth = parts.length - 1; depth >= 0; depth--) {
      const folder = depth === 0 ? "." : parts.slice(0, depth).join("/");
      const found = this.read(folder);
      if (found === "too_large") {
        skippedTooLarge = true;
      } else if (
        found !== null &&
        isWorkspaceMember(found, parts.slice(depth).join("/"))
      ) {
        return { folder, skippedTooLarge };
      }
    }
    return { folder: "", skippedTooLarge };
  }

  private read(folder: string): readonly string[] | "too_large" | null {
    const cached = this.files.get(folder);
    if (cached !== undefined) return cached;
    const out = this.load(folder);
    this.files.set(folder, out);
    return out;
  }

  private load(folder: string): readonly string[] | "too_large" | null {
    const read = readGuarded(
      this.root,
      joinPath(folder === "." ? "" : folder, workspaceFileName),
      { limit: maxWorkspaceFileBytes, over: "refuse" },
    );
    if (read.kind === "too_large") return "too_large";
    if (read.kind !== "ok") return null;
    try {
      return packagesOf(yaml.documents(read.data)[0]);
    } catch (e) {
      if (e instanceof yaml.YAMLError || e instanceof yaml.YAMLTypeError) {
        return null;
      }
      throw e;
    }
  }
}

// packagesOf returns the string items of the `packages` sequence of a
// document whose top level is a mapping, or null for anything else. It looks
// at three levels of the node tree and follows no alias.
function packagesOf(doc: yaml.Node | undefined): string[] | null {
  const top = doc?.content[0];
  if (top?.kind !== yaml.MappingNode) return null;
  for (let i = 0; i + 1 < top.content.length; i += 2) {
    const key = top.content[i];
    const value = top.content[i + 1];
    if (key?.kind !== yaml.ScalarNode || key.value !== "packages") continue;
    if (value?.kind !== yaml.SequenceNode) return null;
    const out: string[] = [];
    for (const item of value.content) {
      if (item.kind === yaml.ScalarNode && yaml.shortTagOf(item) === strTag) {
        out.push(item.value);
      }
    }
    return out;
  }
  return null;
}

// hasWorkspaceDependency says whether one of the dependency sections names a
// package of its workspace with the `workspace:` protocol.
export function hasWorkspaceDependency(
  ...sections: readonly ReadonlyMap<string, string>[]
): boolean {
  for (const section of sections) {
    for (const range of section.values()) {
      if (range.startsWith("workspace:")) return true;
    }
  }
  return false;
}
