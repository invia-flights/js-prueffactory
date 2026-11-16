// The class of every lockfile entry. The Checks that read the lockfile ask
// here whether an entry is a package that npm downloaded or the project's
// own code, so that all of them answer alike.
import { compareBytes } from "../gocompat/strings.ts";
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
 *   `../shared`) and that records nothing npm downloads: no `resolved` URL,
 *   git reference or tarball and no `integrity`. This is the one rule of every
 *   lockfile Check (spec 19, review fix A3). An entry below `node_modules` is
 *   never local, even when a link points at it and it records no `resolved` and
 *   no `integrity`: `npm ci` downloads it. An entry that records a download is
 *   never local either, wherever its key is and whatever points at it; it is a
 *   registry or a git or URL package, so no link can hide a download from a
 *   Check.
 * - "git-or-url": a package that npm fetches from a git repository, a file or
 *   a URL outside the registry shape.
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
 * link entry is "link" and makes nothing local: whether an entry is local
 * depends on its own key and record alone.
 */
export function classifyEntries(lock: Lock): ReadonlyMap<string, EntryClass> {
  const cached = known.get(lock);
  if (cached !== undefined) {
    return cached;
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
    // Local is a folder of the project that records no download. What sits
    // below node_modules is installed by npm ci, whatever links point at it
    // and whatever the entry records: a lockfile must not hide a download
    // from the Checks by putting a link in front of it.
    if (isProjectFolder(key) && !downloads(e)) {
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
 * isProjectFolder says whether a lockfile key names a folder of the project:
 * a key that is not below a `node_modules` folder, read as the path it names
 * (`node_modules/../evil` is the folder `evil`).
 */
function isProjectFolder(key: string): boolean {
  return !belowNodeModules(normalizedPath(key));
}

/**
 * localFolders is the keys of the local packages: the entries of class
 * "local", which by the rule of classifyEntries are all folders of the
 * project. A Check that leaves entries out of what it examines uses this
 * set, so a lockfile cannot hide a package that is installed under
 * `node_modules` by making it look local.
 */
export function localFolders(lock: Lock): Set<string> {
  const out = new Set<string>();
  for (const [key, class_] of classifyEntries(lock)) {
    if (class_ === "local") {
      out.add(key);
    }
  }
  return out;
}

/**
 * DependencyEntry is a lockfile entry that is a dependency: its key, the
 * entry and its class.
 */
export interface DependencyEntry {
  key: string;
  entry: Entry;
  class: "registry" | "git-or-url" | "local";
}

const dependencies = new WeakMap<Lock, readonly DependencyEntry[]>();
const downloaded = new WeakMap<Lock, readonly DependencyEntry[]>();

/**
 * dependencyEntries is the one rule for which lockfile entries are
 * dependencies: every entry but the root package and the links, in byte order
 * of the key. A local package (the folder of a `file:` dependency or of a
 * workspace member) is a dependency of the project, and its class says so; a
 * link is only npm's pointer to it. Every step that reads the lockfile takes
 * its entries from here and adds its own conditions on the entry's fields
 * only. The answer for a Lock is kept, so callers must not change it.
 */
export function dependencyEntries(lock: Lock): readonly DependencyEntry[] {
  const known = dependencies.get(lock);
  if (known !== undefined) {
    return known;
  }
  const classes = classifyEntries(lock);
  const out: DependencyEntry[] = [];
  for (const [key, entry] of lock.packages) {
    const class_ = classes.get(key);
    if (class_ !== undefined && class_ !== "link") {
      out.push({ key, entry, class: class_ });
    }
  }
  out.sort((a, b) => compareBytes(a.key, b.key));
  dependencies.set(lock, out);
  return out;
}

/**
 * downloadedEntries is the dependency entries that npm downloads: the
 * dependencyEntries without the local packages, which are the project's own
 * code. A step about what was fetched (integrity, registry answers, the
 * SBOM's count of incomplete entries) reads these.
 */
export function downloadedEntries(lock: Lock): readonly DependencyEntry[] {
  const known = downloaded.get(lock);
  if (known !== undefined) {
    return known;
  }
  const out = dependencyEntries(lock).filter((d) => isDownloaded(d.class));
  downloaded.set(lock, out);
  return out;
}

/**
 * isDownloaded says whether npm downloads an entry of this class, for a step
 * that walks every key of the lockfile and has a use for the links too. An
 * entry without a class is the root package.
 */
export function isDownloaded(class_: EntryClass | undefined): boolean {
  return class_ === "registry" || class_ === "git-or-url";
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

/** tarballPattern is the end of the path of a tarball that npm unpacks. */
const tarballPattern = /\.(?:tgz|tar|tar\.gz)$/i;

/**
 * downloads says whether the entry records something that npm fetches and
 * unpacks: a `resolved` with a scheme (a URL or a git reference) or one that
 * names a tarball, or an integrity hash, which only a fetched archive has.
 * The folder of a local package has none of them.
 */
function downloads(e: Entry): boolean {
  return (
    hasScheme(e.resolved) ||
    tarballPattern.test(e.resolved) ||
    e.integrity.trim() !== ""
  );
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
