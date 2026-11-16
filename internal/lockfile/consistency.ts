import semver from "semver";

import { compareBytes } from "../gocompat/strings.ts";
import type { Entry, Lock } from "./lockfile.ts";
import type { Manifest } from "./manifest.ts";

// MismatchKind says how a manifest dependency and the lockfile disagree:
// "missing" (the lockfile installs nothing for the dependency), "specifier"
// (the lockfile holds a package that does not match the manifest: a Gate) or
// "changed" (the manifest's specifier differs from the one the lockfile's root
// entry records, and the tool cannot tell whether `npm ci` accepts that: a
// warning).
//
// A fourth kind is no mismatch: "unjudged" is a dependency whose range is
// longer than maxRangeBytes and that the lockfile's root entry records
// unchanged, so the Check has no Finding for it. The caller counts it for a
// Limitation.
export type MismatchKind = "missing" | "specifier" | "changed" | "unjudged";

export const MissingDependency: MismatchKind = "missing";
export const SpecifierMismatch: MismatchKind = "specifier";
export const SpecifierChanged: MismatchKind = "changed";
export const RangeNotJudged: MismatchKind = "unjudged";

// Mismatch is one dependency of the manifest that `npm ci` would refuse (a
// "missing" or "specifier" one) or may refuse (a "changed" one).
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
  // lockName is the package the lockfile installs, for a SpecifierMismatch of
  // an alias whose target is another package; "" otherwise.
  lockName: string;
  // lockSpecifier is the specifier the lockfile's root entry records, for a
  // SpecifierChanged; "" when it records none.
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
// the decision, as in npm. An alias (`npm:<name>@<range>`) is judged by its
// target: the locked package must be that name and its version must satisfy
// the range. A dist-tag is satisfied by any locked version, as npm treats it.
// A specifier that names a place (a git reference, a URL, a file path) and a
// range longer than maxRangeBytes cannot be judged: when the root entry's
// record differs from it, that is a SpecifierChanged; a range longer than
// maxRangeBytes whose record is the same is a RangeNotJudged. The result is
// ordered by section and name.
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
          lockName: "",
          lockSpecifier: "",
          ...extra,
        });
      };
      const installed = l.packages.get("node_modules/" + name);
      if (installed === undefined) {
        found(MissingDependency, {});
        continue;
      }
      let verdict: Verdict;
      let range = specifier;
      const alias = parseAlias(specifier);
      if (alias !== null) {
        const lockName = installed.name === "" ? name : installed.name;
        if (!installed.link && lockName !== alias.name) {
          found(SpecifierMismatch, { lockName });
          continue;
        }
        range = alias.range;
        verdict = judge(alias.range, installed.version);
      } else if (namesAPlace(specifier)) {
        verdict = Unjudged;
      } else {
        verdict = judge(specifier, installed.version);
      }
      if (verdict === Unsatisfied) {
        found(SpecifierMismatch, { lockVersion: installed.version });
      } else if (verdict === Unjudged) {
        const recorded =
          root === undefined ? specifier : rootSpecifier(root, name);
        if (recorded !== specifier) {
          found(SpecifierChanged, { lockSpecifier: recorded ?? "" });
        } else if (Buffer.byteLength(range) > maxRangeBytes) {
          found(RangeNotJudged, {});
        }
      }
    }
  }
  return out;
}

// parseAlias reads `npm:<name>@<range>`, the specifier of an npm alias, into
// the target name and the range ("" when there is none, which npm reads as the
// latest dist-tag). It returns null for any other specifier.
function parseAlias(specifier: string): { name: string; range: string } | null {
  if (!specifier.startsWith("npm:")) return null;
  const target = specifier.slice("npm:".length);
  const at = target.lastIndexOf("@");
  if (at <= 0) return { name: target, range: "" };
  return { name: target.slice(0, at), range: target.slice(at + 1) };
}

// namesAPlace says that a specifier is a git reference, a URL or a file path.
// A semver range or a dist-tag contains neither a ":" nor a "/".
function namesAPlace(specifier: string): boolean {
  return specifier.includes(":") || specifier.includes("/");
}

// Verdict is what the matcher says of a locked version and a range.
type Verdict = "satisfied" | "unsatisfied" | "unjudged";
const Satisfied: Verdict = "satisfied";
const Unsatisfied: Verdict = "unsatisfied";
const Unjudged: Verdict = "unjudged";

// judge says whether the locked version meets the range, as npm's `semver`
// decides it (loose, as npm reads a registry specifier). A range longer than
// maxRangeBytes cannot be judged. A text that does not parse is a dist-tag, as
// npm reads it, and any locked version satisfies a dist-tag; an entry without
// a usable version (a link) is not judged and passes.
function judge(range: string, version: string): Verdict {
  if (Buffer.byteLength(range) > maxRangeBytes) return Unjudged;
  if (Buffer.byteLength(version) > maxRangeBytes) return Satisfied;
  if (semver.validRange(range, true) === null) return Satisfied;
  if (semver.valid(version, true) === null) return Satisfied;
  return semver.satisfies(version, range, true) ? Satisfied : Unsatisfied;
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
