// What the Checks that need the installed dependencies of a package share: the
// ID of package.install (their prerequisite), where the Working copy is
// mounted in a container, the images and the environment of the npm
// containers, and the key under which the install leaves a lockfile it
// produced. They live here and not in the module of package.install, so that
// no Check imports another Check for them.
import type { Context, Package } from "../discovery/discovery.ts";

export const packageInstallID = "package.install";

// Where the Working copy is mounted in the containers that use it.
export const workMount = "/work";

/**
 * unsupportedInstallReason explains why a package cannot be installed, for
 * list-checks, or is empty when it can. A package whose install is
 * unsupported is unsupported for everything that needs the installed
 * dependencies.
 */
export function unsupportedInstallReason(c: Context): string {
  if (c.package?.installUnsupported == null) {
    return "";
  }
  return "unsupported: " + c.package.installUnsupported.reason;
}

/**
 * nodeImages is the images answer of Checks that run npm in the package's
 * image: none for a package that cannot be installed.
 */
export function nodeImages(c: Context): string[] {
  if (
    c.package === null ||
    c.node === null ||
    c.package.installUnsupported != null
  ) {
    return [];
  }
  return [c.node.image];
}

/** workPath is the folder of a package in the Working copy. */
export function workPath(pkg: Package): string {
  return pkg.path === "." ? workMount : workMount + "/" + pkg.path;
}

/**
 * npmEnv is the only environment of an npm container. Nothing of the host's
 * environment gets in. The log is written at level http so that what the
 * install fetched is recorded.
 */
export function npmEnv(
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return {
    npm_config_update_notifier: "false",
    npm_config_progress: "false",
    npm_config_loglevel: "http",
    ...extra,
  };
}

/**
 * producedLockfileKey is where package.install leaves the lockfile it
 * produced for a package without one, for security.dependencies (Go: in
 * security_dependencies.go).
 */
export function producedLockfileKey(contextID: string): string {
  return "npm-lockfile/" + contextID;
}
