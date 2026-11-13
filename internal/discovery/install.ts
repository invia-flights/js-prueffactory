import { join as joinPath } from "node:path";

import { clean } from "../gocompat/path.ts";
import { detect, type Manager } from "../lockfile/detect.ts";
import {
  maxProjectFileBytes,
  readCapped,
  regularSize,
} from "../checks/readcap.ts";
import { unsupportedLockfileVersion } from "../lockfile/lockfile.ts";
import {
  lockfileNotRegular,
  lockfileTooLarge,
  lockfileVersionUnsupported,
  managerSupport,
  manifestTooLarge,
  type Unsupported,
} from "../lockfile/load.ts";
import { type Manifest, parseManifest } from "../lockfile/manifest.ts";
import type { Package } from "./discovery.ts";
import type { Steps } from "./steps.ts";
import {
  hasWorkspaceDependency,
  PnpmWorkspaces,
  tooLargeWorkspaceFile,
} from "./pnpm_workspace.ts";
import { readManifest, unreadableManifest } from "./manifest.ts";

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
    // Every part of Discovery reads the manifest through readManifest. A
    // manifest that cannot be read gives the package its Limitation here, the
    // first part that reads it; the install is unsupported for one over
    // 16 MiB and for a link that leaves the project. Another broken manifest
    // goes to npm as it is, and package.manifest reports it.
    const read = readManifest(root, dir);
    let m: Manifest | null = null;
    if (read.kind === "ok") {
      try {
        m = parseManifest(read.data);
      } catch {
        m = null;
      }
    } else {
      pkg.manifestCause = read.cause;
      pkg.limitations.push(unreadableManifest(pkg.path, read.cause).limitation);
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
      } else {
        pkg.lockfileUnsupported = unsupportedVersionOf(
          root,
          joinPath(pkg.path, d.npmLockfile),
          d.npmLockfile,
        );
      }
    }
    pkg.manager = d.manager;
    const u = managerSupport(d, m);
    if (u) pkg.installUnsupported = { code: u.code, reason: u.reason };
    if (read.kind === "unreadable" && read.cause === "too_large") {
      pkg.installUnsupported = manifestTooLarge;
      pkg.lockfileUnsupported = manifestTooLarge;
    }
    if (read.kind === "unreadable" && read.cause === "link_outside_project") {
      pkg.installUnsupported = {
        code: "manifest_link_outside_project",
        reason:
          "the package.json is a symbolic link to a file outside the project, and js-prueffactory does not read it",
      };
    }
    yield;
  }
  const pnpmWorkspaces = new PnpmWorkspaces(root);
  for (const pkg of pkgs) {
    if (pkg.installUnsupported !== null) continue;
    const ws = workspaceRootOf(pkg, pkgs, manifests);
    if (ws !== null) {
      const manager = workspaceManagerName(ws.manager);
      pkg.installUnsupported = {
        code: "workspaces_unsupported",
        reason: `the package is a member of the ${manager} workspace of ${workspaceName(ws.path)}, and js-prueffactory does not support ${manager} workspaces`,
      };
      yield;
      continue;
    }
    const pnpm = pnpmWorkspaces.membership(pkg.path);
    const m = manifests.get(pkg.path) ?? null;
    if (pnpm.folder !== "") {
      pkg.installUnsupported = {
        code: "workspaces_unsupported",
        reason: `the package is a member of the pnpm workspace of ${workspaceName(pnpm.folder)}, and js-prueffactory does not support pnpm workspaces`,
      };
    } else if (
      m !== null &&
      hasWorkspaceDependency(
        m.dependencies,
        m.devDependencies,
        m.optionalDependencies,
      )
    ) {
      pkg.installUnsupported = {
        code: "workspaces_unsupported",
        reason:
          "the package depends on a package of its workspace with `workspace:`, which only a pnpm workspace resolves, and js-prueffactory does not support pnpm workspaces",
      };
    } else if (pnpm.skippedTooLarge) {
      pkg.limitations.push(tooLargeWorkspaceFile);
    }
    yield;
  }
}

// unsupportedVersionOf is the Unsupported of a lockfile whose version is not
// 2 or 3, or null. The lockfile Checks end unsupported with the same words,
// so list-checks shows them before the Run. A lockfile that cannot be read
// or whose version is not readable is the Run's to report.
function unsupportedVersionOf(
  root: string,
  rel: string,
  name: string,
): Unsupported | null {
  let data: Uint8Array;
  try {
    data = readCapped(root, rel, maxProjectFileBytes);
  } catch {
    return null;
  }
  const err = unsupportedLockfileVersion(data);
  return err === null ? null : lockfileVersionUnsupported(name, err);
}

function workspaceName(rootPath: string): string {
  return rootPath === "." ? "the project root" : rootPath;
}

// workspaceManagerName is how a reason names the package manager of a
// workspace.
function workspaceManagerName(manager: Manager): string {
  switch (manager) {
    case "yarn":
      return "Yarn";
    case "bun":
      return "Bun";
    case "deno":
      return "Deno";
    default:
      return manager;
  }
}

// workspaceRootOf returns the package whose `workspaces` field names pkg, or
// null when there is none. The manager of that package says whose workspace
// it is.
function workspaceRootOf(
  pkg: Package,
  pkgs: readonly Package[],
  manifests: ReadonlyMap<string, Manifest | null>,
): Package | null {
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
    if (m.isWorkspaceMember(clean(rel))) return other;
  }
  return null;
}
