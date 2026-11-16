import {
  errNotRegular,
  errTooLarge,
  maxProjectFileBytes,
  readCapped,
} from "../checks/readcap.ts";
import { readManifest } from "../discovery/manifest.ts";
import { GoError } from "../gocompat/os.ts";
import { join } from "../gocompat/path.ts";
import { Detection, detect, NPM } from "./detect.ts";
import type { Lock } from "./lockfile.ts";
import { parseLock, SyntaxError, UnsupportedVersionError } from "./lockfile.ts";
import type { Manifest } from "./manifest.ts";
import { parseManifest } from "./manifest.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";

// Unsupported says why the lockfile of a package cannot be used by the
// lockfile-based native Checks. code is a stable reason code for the Report.
export interface Unsupported {
  readonly code: ReasonCode;
  readonly reason: string;
}

// Loaded is everything the lockfile Checks need to know about one package
// folder. load never fails: every problem is a field.
export class Loaded extends Detection {
  // manifest is null when package.json is missing or manifestErr is set.
  manifest: Manifest | null = null;
  manifestErr: Error | null = null;
  // lockfileName is the npm lockfile that was read, or "".
  lockfileName = "";
  // lock is set only when the lockfile is usable.
  lock: Lock | null = null;
  // lockRaw is the lockfile as read, or null when it was not read or not
  // readable. It is set also when the lockfile is broken or unsupported.
  lockRaw: Uint8Array | null = null;
  // lockErr is set when the lockfile exists but is broken. A lockfile of an
  // unsupported version is not broken.
  lockErr: Error | null = null;
  // unsupported is null exactly when lock can be used by every lockfile
  // Check. The Checks report their Execution as unsupported with this code
  // and reason, except for a broken lockfile (code "lockfile_invalid"),
  // which package.manifest reports as a Gate.
  unsupported: Unsupported | null = null;
}

// lockfileTooLarge and manifestTooLarge are what a Check says about a
// lockfile or a package.json over maxProjectFileBytes (16 MiB), which no
// reader loads. Discovery and the Checks use the same words.
export const lockfileTooLarge: Unsupported = {
  code: "lockfile_too_large",
  reason: `the lockfile is larger than ${String(maxProjectFileBytes >> 20)} MiB`,
};
export const manifestTooLarge: Unsupported = {
  code: "manifest_too_large",
  reason: `package.json is larger than ${String(maxProjectFileBytes >> 20)} MiB`,
};

// lockfileNotRegular is what a Check says about a lockfile that is a
// symbolic link or another file that is not a regular one: the capped reader
// does not follow it.
export function lockfileNotRegular(name: string): Unsupported {
  return {
    code: "lockfile_unreadable",
    reason: `${name} is a symbolic link or not a regular file, which the Checks do not follow`,
  };
}

// lockfileVersionUnsupported is what a Check says about a lockfile of a
// version other than 2 or 3. Discovery and the Checks use the same words, so
// list-checks shows what the Run gives.
export function lockfileVersionUnsupported(
  name: string,
  err: UnsupportedVersionError,
): Unsupported {
  return {
    code: "lockfile_version_unsupported",
    reason: `${name}: ${err.message}`,
  };
}

// load reads the package.json and the npm lockfile of the package at
// packagePath (relative to root, the Snapshot; the root itself by default).
// Both reads go through the guarded reader of root.
export function load(root: string, packagePath = "."): Loaded {
  const dir = join(root, packagePath);
  const l = new Loaded();
  // The manifest is read by the one reader. What it could not read gives the
  // error of the capped reader; text that is no JSON object gives the parser's
  // SyntaxError, which says where it breaks.
  const read = readManifest(root, packagePath);
  if (read.kind === "unreadable" && read.cause !== "not_json") {
    l.manifestErr = read.error;
  } else {
    try {
      l.manifest = parseManifest(read.data);
    } catch (err) {
      l.manifestErr = asError(err);
    }
  }
  Object.assign(l, detect(dir, l.manifest));

  l.unsupported =
    l.manifestErr === errTooLarge
      ? manifestTooLarge
      : managerSupport(l, l.manifest);

  if (l.npmLockfile === "") {
    l.unsupported ??= {
      code: "no_lockfile",
      reason: "the package has no package-lock.json or npm-shrinkwrap.json",
    };
    return l;
  }
  l.lockfileName = l.npmLockfile;
  try {
    l.lockRaw = readCapped(
      root,
      join(packagePath, l.npmLockfile),
      maxProjectFileBytes,
    );
    l.lock = parseLock(l.lockRaw);
  } catch (err) {
    if (err === errTooLarge) {
      l.unsupported ??= lockfileTooLarge;
    } else if (err === errNotRegular) {
      l.unsupported ??= lockfileNotRegular(l.npmLockfile);
    } else if (err instanceof UnsupportedVersionError) {
      l.unsupported ??= lockfileVersionUnsupported(l.npmLockfile, err);
    } else {
      l.lockErr = asError(err);
      l.unsupported ??= {
        code: "lockfile_invalid",
        reason: `${l.npmLockfile} is broken: ${l.lockErr.message}`,
      };
    }
  }
  if (l.unsupported !== null) l.lock = null;
  return l;
}

// managerSupport says whether the package manager of a package is one this
// release supports. It returns null for npm without workspaces, and
// otherwise the code and reason that make the package unsupported for
// everything that needs its dependencies installed.
export function managerSupport(
  d: Detection,
  m: Manifest | null,
): Unsupported | null {
  if (d.manager !== NPM) {
    return {
      code: "package_manager_unsupported",
      reason: `the package uses ${d.manager} (${d.managerEvidence()}), and js-prueffactory supports only npm`,
    };
  }
  if (m?.hasWorkspaces) {
    return {
      code: "workspaces_unsupported",
      reason:
        "the package.json has a workspaces field, and js-prueffactory does not support npm workspaces",
    };
  }
  return null;
}

// asError keeps the errors Go returns here (a failed read, a broken
// document) and the capped reader's two refusals, and rethrows anything else.
function asError(err: unknown): Error {
  if (err instanceof Error) {
    if (err === errTooLarge || err === errNotRegular) return err;
    if (err instanceof GoError || err instanceof SyntaxError) return err;
  }
  throw err;
}
