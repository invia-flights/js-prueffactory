import { join as joinPath } from "node:path";

import { clean } from "../gocompat/path.ts";
import { detect } from "../lockfile/detect.ts";
import { maxProjectFileBytes, regularSize } from "../checks/readcap.ts";
import {
  lockfileNotRegular,
  lockfileTooLarge,
  managerSupport,
  manifestTooLarge,
} from "../lockfile/load.ts";
import { type Manifest, parseManifest } from "../lockfile/manifest.ts";
import type { Package } from "./discovery.ts";
import type { Steps } from "./steps.ts";
import { readConfig } from "./tsemit.ts";

// readInstallInfo decides how the dependencies of every package get
// installed: with npm, from a lockfile or without, or not at all because the
// package uses another package manager or sits in an npm workspace. npm is
// the only package manager the tool installs with.
export function* readInstallInfo(
  root: string,
  pkgs: readonly Package[],
): Steps<void> {
  const manifests = new Map<string, Manifest | null>();
  for (const pkg of pkgs) {
    const dir = joinPath(root, pkg.path);
    // Go reads the manifest with a plain os.ReadFile (install.go:28), which
    // follows every link. The port follows one that stays inside the
    // project; a link that leaves it is not read, and the package says so
    // (see readConfig). A special package.json counts as missing; one over 16 MiB makes the package unsupported.
    const read = readConfig(root, joinPath(dir, "package.json"));
    let m: Manifest | null = null;
    if (read.kind === "ok") {
      try {
        m = parseManifest(read.data);
      } catch {
        m = null;
      }
    }
    manifests.set(pkg.path, m);
    const d = detect(dir, m);
    pkg.npmLockfile = d.npmLockfile;
    if (d.npmLockfile !== "") {
      const size = regularSize(root, joinPath(pkg.path, d.npmLockfile));
      if (size === undefined) {
        pkg.lockfileUnsupported = lockfileNotRegular(d.npmLockfile);
      } else if (size > maxProjectFileBytes) {
        pkg.lockfileUnsupported = lockfileTooLarge;
      }
    }
    pkg.manager = d.manager;
    const u = managerSupport(d, m);
    if (u) pkg.installUnsupported = { code: u.code, reason: u.reason };
    if (read.kind === "too_large") {
      pkg.installUnsupported = manifestTooLarge;
      pkg.lockfileUnsupported = manifestTooLarge;
    }
    if (read.kind === "outside") {
      pkg.installUnsupported = {
        code: "manifest_link_outside_project",
        reason:
          "the package.json is a symbolic link to a file outside the project, and js-prueffactory does not read it",
      };
    }
    yield;
  }
  for (const pkg of pkgs) {
    if (pkg.installUnsupported !== null) continue;
    const ws = workspaceRootOf(pkg, pkgs, manifests);
    if (ws !== "") {
      pkg.installUnsupported = {
        code: "workspaces_unsupported",
        reason: `the package is a member of the npm workspace of ${workspaceName(ws)}, and js-prueffactory does not support npm workspaces`,
      };
    }
    yield;
  }
}

function workspaceName(rootPath: string): string {
  return rootPath === "." ? "the project root" : rootPath;
}

// workspaceRootOf returns the path of the package whose `workspaces` field
// names pkg, or "" when there is none.
function workspaceRootOf(
  pkg: Package,
  pkgs: readonly Package[],
  manifests: ReadonlyMap<string, Manifest | null>,
): string {
  for (const other of pkgs) {
    const m = manifests.get(other.path) ?? null;
    if (other === pkg || !m?.hasWorkspaces) continue;
    let rel = pkg.path;
    if (other.path !== ".") {
      if (!pkg.path.startsWith(other.path + "/")) continue;
      rel = pkg.path.slice(other.path.length + 1);
    } else if (pkg.path === ".") {
      continue;
    }
    if (m.isWorkspaceMember(clean(rel))) return other.path;
  }
  return "";
}
