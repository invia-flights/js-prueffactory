// The public npm registry, in one place: which host is it, and which scopes
// does a project's .npmrc send elsewhere. security.integrity,
// security.dependencies and the install classifier all ask here, so they
// never disagree about it. The registry-data helper of the container keeps
// the same two host names in js/registry-data.js (`publicHosts`), which runs
// outside this process; change both together.
import { parseText } from "../gocompat/neturl.ts";
import type { NpmrcEntry } from "./lockfile_support.ts";

/**
 * publicRegistryHosts are the two official host names of the public npm
 * registry; npm treats both as it.
 */
const publicRegistryHosts: ReadonlySet<string> = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
]);

/**
 * isPublicRegistryHost says whether a host is the public npm registry. A host
 * name is case-insensitive; a host with a port, or with any other text, is
 * not the registry.
 */
export function isPublicRegistryHost(host: string): boolean {
  return publicRegistryHosts.has(
    host.replace(/[A-Z]/g, (c) => c.toLowerCase()),
  );
}

/**
 * hostnameOf is url.Parse(s).Hostname() as a byte string, or undefined where
 * Go fails to parse.
 */
export function hostnameOf(s: string): string | undefined {
  try {
    return parseText(s).hostname();
  } catch {
    return undefined;
  }
}

/**
 * ScopeRegistries are the scopes that a project's .npmrc maps to a registry
 * other than the public one: the scope with its `@` (`@acme`) to the host
 * name of that registry, or to "" when the setting names no host the tool
 * can read (no http or https address, or a `${VAR}` that it does not
 * interpolate). A scope that .npmrc maps only to the public registry is not
 * in it.
 */
export type ScopeRegistries = ReadonlyMap<string, string>;

/** noScopeRegistries is the answer for a project whose .npmrc maps no scope. */
export const noScopeRegistries: ScopeRegistries = new Map();

const scopeRegistrySuffix = ":registry";

/**
 * scopeRegistries reads the `@scope:registry` lines of an .npmrc, in one
 * pass over its lines. When a scope is set more than once and any setting
 * names another registry than the public one, the scope is in the answer: a
 * package is never read as covered on a guess.
 */
export function scopeRegistries(
  entries: readonly NpmrcEntry[],
): ScopeRegistries {
  const out = new Map<string, string>();
  for (const { key, value } of entries) {
    if (!key.startsWith("@") || !key.endsWith(scopeRegistrySuffix)) {
      continue;
    }
    const scope = key.slice(0, key.length - scopeRegistrySuffix.length);
    const host = registryHost(value);
    if (host !== "" && isPublicRegistryHost(host)) {
      continue;
    }
    if (!out.has(scope) || out.get(scope) === "") {
      out.set(scope, host);
    }
  }
  return out;
}

/** registryHost is the host name of an http(s) registry address, or "" for any other value. */
function registryHost(value: string): string {
  if (value.includes("${")) {
    return "";
  }
  const start = value.slice(0, 8).toLowerCase();
  if (!start.startsWith("http://") && !start.startsWith("https://")) {
    return "";
  }
  return hostnameOf(value) ?? "";
}

/** packageScope is the scope of a package name with its `@` (`@acme` for `@acme/core`), or "" for an unscoped name. */
export function packageScope(name: string): string {
  if (!name.startsWith("@")) {
    return "";
  }
  const slash = name.indexOf("/");
  return slash < 0 ? "" : name.slice(0, slash);
}
