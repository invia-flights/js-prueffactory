// Which Biome versions lint.existing reads. The reader of Biome's JSON report
// is built for and tested against the reports of Biome 2.x (recorded from
// 2.0.0, 2.1.2 and 2.6.4); no test covers Biome 1.x, whose report may differ.
// A project that uses Biome 1.x gets `unsupported` with the reason code
// biome_version_unsupported, so that an untested reader never produces
// Findings (spec 22, ticket 19, finding L14).
import type { Package } from "../discovery/discovery.ts";
import { load } from "../lockfile/load.ts";
import type { Lock } from "../lockfile/lockfile.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";

/** BiomeUnsupported is the reason code and reason of a Biome version the Check does not read. */
export interface BiomeUnsupported {
  readonly code: ReasonCode;
  readonly reason: string;
}

/** biomeModule is the package of Biome in a lockfile and in node_modules. */
export const biomeModule = "@biomejs/biome";

/** firstSupportedBiomeMajor is the oldest major version of Biome that the reader covers. */
const firstSupportedBiomeMajor = 2;

// A version is read only in the plain form of semver: a text of another shape
// is project or tool text and says nothing, and it is never shown.
const semver = /^(\d{1,6})\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$/;

/**
 * biomeUnsupported says whether a Biome version is one the Check does not
 * read: null for Biome 2.x or later, and for a version it cannot read as a
 * version (what is not understood is not claimed). The reason names the
 * version, which is shown only in its plain semver form.
 */
export function biomeUnsupported(version: string): BiomeUnsupported | null {
  const m = semver.exec(version);
  if (m === null || Number(m[1]) >= firstSupportedBiomeMajor) {
    return null;
  }
  return {
    code: "biome_version_unsupported",
    reason: `the package uses Biome ${version}; the reader of Biome's JSON report is tested for Biome 2.x only, so Biome 1.x is not supported`,
  };
}

/**
 * lockedBiomeVersion is the version of Biome that an npm lockfile locks at the
 * top of its node_modules, or "" for no lockfile that can be read or none
 * that locks Biome.
 */
export function lockedBiomeVersion(lock: Lock | null): string {
  return lock?.packages.get(`node_modules/${biomeModule}`)?.version ?? "";
}

/**
 * lockedBiomeUnsupported reads the lockfile of a package in the Snapshot and
 * says whether it locks a version of Biome that the Check does not read.
 * list-checks asks it before the Run.
 */
export function lockedBiomeUnsupported(
  root: string,
  pkg: Package,
): BiomeUnsupported | null {
  return biomeUnsupported(lockedBiomeVersion(load(root, pkg.path).lock));
}
