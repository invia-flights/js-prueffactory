import semver from "semver";

import { compareBytes } from "../gocompat/strings.ts";
import type { Entry, Lock } from "./lockfile.ts";
import type { Manifest } from "./manifest.ts";

// MismatchKind says how a manifest dependency and the lockfile disagree:
// "missing" (the lockfile installs nothing for the dependency) or "specifier"
// (the lockfile holds a package that does not match the manifest).
export type MismatchKind = "missing" | "specifier";

export const MissingDependency: MismatchKind = "missing";
export const SpecifierMismatch: MismatchKind = "specifier";

// Mismatch is one dependency of the manifest that `npm ci` would refuse.
export interface Mismatch {
  kind: MismatchKind;
  name: string;
  // section is the manifest section that declares it: dependencies,
  // devDependencies or optionalDependencies.
  section: string;
  specifier: string; // as in package.json
  // lockVersion is the version the lockfile installs, for a SpecifierMismatch
  // of a semver range that this version does not satisfy; "" otherwise.
  lockVersion: string;
  // lockSpecifier is the specifier the lockfile's root entry records, for a
  // SpecifierMismatch of a specifier that is no semver range.
  lockSpecifier: string;
}

// maxRangeBytes is the longest text the range matcher gets. A longer range
// is not judged: the matcher's cost grows with the text, and the text is the
// project's.
export const maxRangeBytes = 256;

// check compares the dependencies of a manifest with a lockfile, the way
// `npm ci` does before it installs. For a semver range the package that the
// root resolves for the name (node_modules/<name>) must exist, and its
// version must satisfy the range; what the root entry records is no part of
// the decision, as in npm. A specifier that names a place (a git reference, a
// URL, a file path, an alias) is still compared as text with the root entry's
// record. The result is ordered by section and name.
export function check(m: Manifest, l: Lock): Mismatch[] {
  const root = l.packages.get("");
  const out: Mismatch[] = [];
  const sections: [string, ReadonlyMap<string, string>][] = [
    ["dependencies", m.dependencies],
    ["devDependencies", m.devDependencies],
    ["optionalDependencies", m.optionalDependencies],
  ];
  for (const [section, deps] of sections) {
    for (const name of [...deps.keys()].sort(compareBytes)) {
      const specifier = deps.get(name) ?? "";
      const found = (kind: MismatchKind, extra: Partial<Mismatch>): void => {
        out.push({
          kind,
          name,
          section,
          specifier,
          lockVersion: "",
          lockSpecifier: "",
          ...extra,
        });
      };
      const installed = l.packages.get("node_modules/" + name);
      if (installed === undefined) {
        found(MissingDependency, {});
      } else if (namesAPlace(specifier)) {
        const recorded =
          root === undefined ? undefined : rootSpecifier(root, name);
        if (root !== undefined && recorded === undefined) {
          found(MissingDependency, {});
        } else if (recorded !== undefined && recorded !== specifier) {
          found(SpecifierMismatch, { lockSpecifier: recorded });
        }
      } else if (unsatisfied(specifier, installed.version)) {
        found(SpecifierMismatch, { lockVersion: installed.version });
      }
    }
  }
  return out;
}

// namesAPlace says that a specifier is a git reference, a URL, a file path or
// an alias. A semver range or a dist-tag contains neither a ":" nor a "/".
function namesAPlace(specifier: string): boolean {
  return specifier.includes(":") || specifier.includes("/");
}

// unsatisfied says that the locked version breaks the range, as npm's
// `semver` decides it (loose, as npm reads a registry specifier). A range that
// is too long or does not parse, a dist-tag, and an entry without a usable
// version (a link) are not judged.
function unsatisfied(range: string, version: string): boolean {
  if (Buffer.byteLength(range) > maxRangeBytes) return false;
  if (Buffer.byteLength(version) > maxRangeBytes) return false;
  if (semver.validRange(range, true) === null) return false;
  if (semver.valid(version, true) === null) return false;
  return !semver.satisfies(version, range, true);
}

function rootSpecifier(root: Entry, name: string): string | undefined {
  for (const deps of [
    root.dependencies,
    root.devDependencies,
    root.optionalDependencies,
    root.peerDependencies,
  ]) {
    const spec = deps.get(name);
    if (spec !== undefined) return spec;
  }
  return undefined;
}
