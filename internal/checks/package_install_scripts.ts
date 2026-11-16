import { join } from "node:path";

import { type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import { trimSpaceBytes } from "../gocompat/utf8.ts";
import { dependencyEntries } from "../lockfile/classify.ts";
import { trimBOM } from "../lockfile/lockfile.ts";
import { type Metric, StatusCompleted } from "../resultset/types.ts";
import { newMetric } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import type { Input } from "./input.ts";
import {
  lockfileApplicability,
  lockfileUnsupported,
  loadPackageLockfile,
  lowerByteString,
  readNpmrc,
} from "./lockfile_support.ts";
import { metricInstallScripts } from "./names.ts";
import { Turns } from "./turns.ts";
import { maxProjectFileBytes, readCapped, relIn } from "./readcap.ts";

export const packageInstallScriptsID = "package.install-scripts";

/**
 * packageInstallScripts lists the lockfile entries that have
 * `hasInstallScript`, the dependencies that run code when they are
 * installed, and records whether the project declares an `allowScripts`
 * policy for them, in package.json or .npmrc. It is native, reads the
 * host-side Snapshot copy and is a side indicator: it reports Metrics and no
 * Findings, because a dependency with an install script is no defect
 * (fsevents has one).
 *
 * Metrics: `install_scripts` (the number of entries), `allow_scripts_policy`
 * (1 when a policy is declared, otherwise 0) and one `install_script:<entry>`
 * with value 1 for each lockfile entry that has the script.
 */
export const packageInstallScripts: Check = {
  applicability(_p, c) {
    return lockfileApplicability(packageInstallScriptsID, c);
  },

  unsupported: lockfileUnsupported,

  async run(signal, input) {
    const [lock, unsupported] = loadPackageLockfile(input);
    if (unsupported !== null) {
      return unsupported;
    }
    const turns = new Turns(signal);
    turns.stop();
    const policy = declaresAllowScripts(input, lock.dir);
    const scripts: Metric[] = [];
    for (const { key, entry: e } of dependencyEntries(lock.lock)) {
      await turns.next();
      if (!e.hasInstallScript) {
        continue;
      }
      scripts.push(
        newMetric({
          name: "install_script:" + key,
          value: 1,
          unit: "packages",
        }),
      );
    }
    return {
      status: StatusCompleted,
      metrics: [
        newMetric({
          name: metricInstallScripts,
          value: scripts.length,
          unit: "packages",
        }),
        newMetric({
          name: "allow_scripts_policy",
          value: policy ? 1 : 0,
          reason: policy
            ? "allowScripts policy declared"
            : "no allowScripts policy in package.json or .npmrc",
          unit: "flag",
        }),
        ...scripts,
      ],
    };
  },
};

register(packageInstallScriptsID, packageInstallScripts);

const allowScriptsDoc: Schema = {
  kind: "struct",
  type: 'struct { AllowScripts json.RawMessage "json:\\"allowScripts\\"" }',
  fields: [{ name: "allowScripts", schema: { kind: "raw" } }],
};

/**
 * declaresAllowScripts reports whether the package.json has an
 * `allowScripts` field or the .npmrc sets `allow-scripts` (in the dashed,
 * camel case or list form).
 */
export function declaresAllowScripts(input: Input, pkgDir: string): boolean {
  let data: Uint8Array | null;
  try {
    data = readCapped(
      input.snapshotDir,
      relIn(input.snapshotDir, join(pkgDir, "package.json")),
      maxProjectFileBytes,
    );
  } catch {
    data = null;
  }
  if (data !== null) {
    let doc: { allowScripts: Uint8Array | null } | null;
    try {
      doc = unmarshal(trimBOM(data), allowScriptsDoc) as {
        allowScripts: Uint8Array | null;
      };
    } catch {
      doc = null;
    }
    if (doc?.allowScripts) {
      const raw = trimSpaceBytes(doc.allowScripts);
      if (raw.length > 0 && Buffer.from(raw).toString("latin1") !== "null") {
        return true;
      }
    }
  }
  for (const { key } of readNpmrc(input, pkgDir)) {
    if (lowerByteString(key).replace(/-|_|\[\]/g, "") === "allowscripts") {
      return true;
    }
  }
  return false;
}
