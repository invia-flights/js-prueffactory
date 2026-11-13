// The class of every lockfile entry. The Checks that read the lockfile ask
// here whether an entry is a package that npm downloaded or the project's
// own code, so that all of them answer alike.
import type { Entry, Lock } from "./lockfile.ts";

/**
 * EntryClass says what a lockfile entry is:
 *
 * - "registry": a package that npm downloads from a registry. It sits below a
 *   `node_modules` folder and its `resolved` is no git or other URL.
 * - "link": an entry with `link: true`, npm's symbolic link below
 *   `node_modules` to a folder of the project (a `file:` dependency or a
 *   workspace member).
 * - "local": a local package, the project's own code: an entry whose key is
 *   not below a `node_modules` folder (`libs/shared-lib`, `packages/app`,
 *   `../shared`) or that a link entry points at. Nothing was downloaded for
 *   it, so it has no `resolved` and no `integrity`.
 * - "git-or-url": a package below `node_modules` that npm fetches from a git
 *   repository, a file or a URL outside the registry shape.
 *
 * The root package, the entry with the key "", has no class.
 */
export type EntryClass = "registry" | "link" | "local" | "git-or-url";

/** The classes of the lockfiles this process has classed, by lockfile. */
const known = new WeakMap<Lock, ReadonlyMap<string, EntryClass>>();

/**
 * classifyEntries classes every entry of a lockfile but the root package,
 * by its key. It is one linear pass, and the answer for a Lock is kept, so
 * every Check that asks gets the same Map; callers must not change it.
 *
 * A key is read as the path it names: `node_modules/../evil` is the folder
 * `evil`, and `libs/../node_modules/a` is a package below `node_modules`. A
 * link points at the entry whose key is its `resolved` path; a link that
 * points at a key that is no entry makes no local package.
 */
export function classifyEntries(lock: Lock): ReadonlyMap<string, EntryClass> {
  const cached = known.get(lock);
  if (cached !== undefined) {
    return cached;
  }
  const targets = new Set<string>();
  for (const e of lock.packages.values()) {
    const target = linkTarget(e);
    if (target !== null) {
      targets.add(target);
    }
  }
  const out = new Map<string, EntryClass>();
  for (const [key, e] of lock.packages) {
    if (key === "") {
      continue;
    }
    if (e.link) {
      out.set(key, "link");
      continue;
    }
    const path = normalizedPath(key);
    if (!belowNodeModules(path) || targets.has(path.join("/"))) {
      out.set(key, "local");
    } else {
      out.set(
        key,
        fetchedFromElsewhere(e.resolved) ? "git-or-url" : "registry",
      );
    }
  }
  known.set(lock, out);
  return out;
}

/**
 * linkTarget is the lockfile key that a link entry points at: its `resolved`
 * path in the form npm writes keys (no `./`, no doubled or trailing slash,
 * `..` resolved), or null for an entry that is no link, a link without a
 * path, a path that is a URL, and a path that names the project itself.
 */
export function linkTarget(e: Entry): string | null {
  if (!e.link || e.resolved === "" || hasScheme(e.resolved)) {
    return null;
  }
  const path = normalizedPath(e.resolved);
  return path.length === 0 ? null : path.join("/");
}

/**
 * normalizedPath splits a path into its segments, without empty and `.`
 * segments, and with each `..` that follows a real segment removing it. A
 * `..` at the start stays: the path leaves the project.
 */
function normalizedPath(path: string): string[] {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === ".." && out.length > 0 && out[out.length - 1] !== "..") {
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out;
}

/** belowNodeModules says whether a node_modules folder holds the last segment. */
function belowNodeModules(path: readonly string[]): boolean {
  for (let i = 0; i < path.length - 1; i++) {
    if (path[i] === "node_modules") {
      return true;
    }
  }
  return false;
}

/** schemePattern is the start of a URL: a scheme and its colon. */
const schemePattern = /^[A-Za-z][A-Za-z0-9+.-]{0,40}:/;

function hasScheme(s: string): boolean {
  return schemePattern.test(s);
}

/**
 * fetchedFromElsewhere says whether a `resolved` value names a git
 * repository, a file or a URL that is not the usual shape of a registry
 * tarball (`.../name/-/name-1.0.0.tgz`). It reads the value alone: whether a
 * host is a registry the project configured is for the Check that has the
 * `.npmrc`.
 */
function fetchedFromElsewhere(resolved: string): boolean {
  const m = schemePattern.exec(resolved);
  if (m === null) {
    return false;
  }
  const scheme = m[0].slice(0, -1).toLowerCase();
  if (scheme === "http" || scheme === "https") {
    return !resolved.includes("/-/");
  }
  return true;
}
