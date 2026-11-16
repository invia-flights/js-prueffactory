// What the project's files say about the registry of a package, for
// package.install when npm answered 404 (spec gates-only-for-real-defects, X3).
// A registry answers 404 for a private package when the request carries no
// credentials, so the install cannot tell a missing package from a hidden one
// by npm's lines alone: it also asks where the project's own files send the
// package. The files are read from the Snapshot through the guarded readers,
// and only when a 404 happened.
import { join } from "../gocompat/path.ts";
import { downloadedEntries } from "../lockfile/classify.ts";
import { type Input } from "./input.ts";
import { loadPackage, lowerByteString, readNpmrc } from "./lockfile_support.ts";
import type { RegistryFacts } from "./package_install_npm.ts";

/** hostOf is the lower-case host of an address, or "" when it is none. */
function hostOf(address: string): string {
  if (address.includes("${")) {
    return "";
  }
  try {
    return new URL(address).host.toLowerCase();
  } catch {
    return "";
  }
}

/** scopeOf is the scope of a scoped package name, such as "@acme", or "". */
function scopeOf(name: string): string {
  const slash = name.indexOf("/");
  return name.startsWith("@") && slash > 1 ? name.slice(0, slash) : "";
}

/** nameOfKey is the package name a lockfile key gives: what follows the last node_modules/. */
function nameOfKey(key: string): string {
  const marker = "node_modules/";
  const i = key.lastIndexOf(marker);
  return i < 0 ? "" : key.slice(i + marker.length);
}

/**
 * projectRegistry reads the .npmrc and the lockfile of the package of the
 * Input's Context when it is asked for a package name, and keeps what it read.
 */
export function projectRegistry(input: Input): RegistryFacts {
  let hostsOfLock: Map<string, Set<string>> | null = null;
  const lockHosts = (): Map<string, Set<string>> => {
    if (hostsOfLock !== null) {
      return hostsOfLock;
    }
    const m = new Map<string, Set<string>>();
    hostsOfLock = m;
    const lock = loadPackage(input).lock;
    for (const { key, entry: e } of lock === null
      ? []
      : downloadedEntries(lock)) {
      const host = hostOf(e.resolved);
      const name = e.name !== "" ? e.name : nameOfKey(key);
      if (host !== "" && name !== "") {
        const hosts = m.get(name) ?? new Set<string>();
        hosts.add(host);
        m.set(name, hosts);
      }
    }
    return m;
  };
  return {
    hostsFor(name) {
      const pkg = input.context.package;
      if (pkg === null) {
        return [];
      }
      const dir =
        pkg.path === "."
          ? input.snapshotDir
          : join(input.snapshotDir, pkg.path);
      const hosts = new Set<string>(lockHosts().get(name));
      // npm's own rule: the registry of the scope, else the default one.
      const scope = scopeOf(name);
      let scoped = "";
      let fallback = "";
      for (const { key, value } of readNpmrc(input, dir)) {
        const k = lowerByteString(key);
        if (k === "registry") {
          fallback = hostOf(value);
        } else if (scope !== "" && k === `${lowerByteString(scope)}:registry`) {
          scoped = hostOf(value);
        }
      }
      const npmrcHost = scoped !== "" ? scoped : fallback;
      if (npmrcHost !== "") {
        hosts.add(npmrcHost);
      }
      return [...hosts];
    },
  };
}
