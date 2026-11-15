import { compareBytes } from "../gocompat/strings.ts";
import { classifyEntries } from "../lockfile/classify.ts";
import { StatusCompleted } from "../resultset/types.ts";
import { newMetric } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import {
  lockfileApplicability,
  lockfileUnsupported,
  loadPackageLockfile,
} from "./lockfile_support.ts";
import {
  licenseNoneInLockfile,
  metricLicensePrefix,
  metricLocalPackages,
} from "./names.ts";
import { Turns } from "./turns.ts";

export const securityLicensesID = "security.licenses";

/**
 * securityLicenses is a license inventory of the locked dependencies,
 * grouped by the SPDX expression in the lockfile's `license` field. Entries
 * without one count as `none_in_lockfile`: the lockfile holds no license for
 * them, but the installed package may still have one (nothing is looked up
 * there). It applies no policy: it reports no Finding, only one Metric per
 * expression named `license:<expression>` with the number of lockfile
 * entries as its value. It is a side indicator.
 *
 * The root package and `link` entries are not dependencies and are not
 * counted. A `bundled` entry is, so it is counted too. A local package (see
 * classifyEntries: an entry that is not below a `node_modules` folder and
 * records no download) is the project's own code, not a downloaded package: it is not counted under a license but in the one
 * Metric `local_packages`, which is there only when the lockfile has one.
 */
export const securityLicenses: Check = {
  applicability(_p, c) {
    return lockfileApplicability(securityLicensesID, c);
  },

  unsupported: lockfileUnsupported,

  async run(signal, input) {
    const [lock, unsupported] = loadPackageLockfile(input);
    if (unsupported !== null) {
      return unsupported;
    }
    const turns = new Turns(signal);
    turns.stop();
    const counts = new Map<string, number>();
    const classes = classifyEntries(lock.lock);
    let local = 0;
    for (const key of lock.keys()) {
      await turns.next();
      const e = lock.packages.get(key);
      const cls = classes.get(key);
      if (e === undefined || cls === "link") {
        continue;
      }
      if (cls === "local") {
        local++;
        continue;
      }
      let license = e.license();
      if (license === "") {
        license = licenseNoneInLockfile;
      }
      counts.set(license, (counts.get(license) ?? 0) + 1);
    }
    // No two names are equal, so the order is total and Go's unstable sort
    // gives the same.
    const names = [...counts.keys()].sort(
      (a, b) =>
        (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || compareBytes(a, b),
    );
    const metrics = names.map((name) =>
      newMetric({
        name: metricLicensePrefix + name,
        value: counts.get(name) ?? 0,
        unit: "packages",
      }),
    );
    if (local > 0) {
      metrics.push(
        newMetric({
          name: metricLocalPackages,
          value: local,
          unit: "packages",
        }),
      );
    }
    return { status: StatusCompleted, metrics };
  },
};

register(securityLicensesID, securityLicenses);
