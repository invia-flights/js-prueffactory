// What Discovery decides to be unsupported, for the Checks that share a
// reason: the install, the Node version and the lockfile of a package. A
// Check's `unsupported` method (see check.ts) returns one of these answers, and
// the Check's `run` asks the same method, so `list-checks` and the Run say the
// same words.
import type { Context, Project } from "../discovery/discovery.ts";
import type { Unsupported } from "../discovery/testcommand.ts";

/**
 * installUnsupported is why a package cannot be installed: a package manager
 * the tool does not support, a lockfile it cannot use, a Node version it does
 * not run. Everything that needs the installed dependencies ends the same way.
 * A package Context without a Node runtime and without any of those reasons
 * is not a state Discovery makes, but it is unsupported with its own code and
 * never without one.
 */
export function installUnsupported(
  _p: Project,
  c: Context,
): Unsupported | null {
  if (c.package === null) return null;
  return c.package.installUnsupported ?? (c.node === null ? noRuntime : null);
}

/** noRuntime is the answer for a package Context that has no Node runtime. */
export const noRuntime: Unsupported = {
  code: "node_runtime_missing",
  reason: "the package has no Node runtime to install with",
};

/** nodeUnsupported is why the package's Node version is not supported. */
export function nodeUnsupported(_p: Project, c: Context): Unsupported | null {
  return c.package?.nodeChoice.unsupported ?? null;
}
