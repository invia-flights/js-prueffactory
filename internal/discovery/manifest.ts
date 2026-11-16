// The one reader of a package.json (spec 19, G6; spec 25, ticket 02).
//
// Discovery (the test script, the Node version, the install, the build-step
// detection) and every Check that looks into a manifest read it through
// readManifest, so they always see the same file. It reads through the
// guarded project file reader (a link that stays inside the project is
// followed, one that leaves it is refused), removes a UTF-8 byte order mark,
// stops at 16 MiB and accepts strict JSON only, as npm does: a comment, a
// trailing comma or a text that is no JSON object is a manifest that cannot
// be read. A manifest that cannot be read is named with one of four causes.
// Discovery gives the package the Limitation `package_json_unreadable` (see
// unreadableManifest); a Check maps the cause to its own Limitation or status.
// A module that reads a file named package.json in any other way fails
// manifest_reader_rule.test.ts.
import {
  maxProjectFileBytes,
  readGuarded,
  refusalError,
  relIn,
} from "../checks/readcap.ts";
import { isAbs, join } from "../gocompat/path.ts";
import { shownPath } from "../checks/shown_text.ts";
import { checkValid } from "../gocompat/unmarshal.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";

/** manifestUnreadableCode is the code of the Limitation and of the reason. */
export const manifestUnreadableCode = "package_json_unreadable";

/**
 * ManifestCause says why a package.json cannot be read: it is no strict JSON
 * object (`not_json`), it is over 16 MiB (`too_large`), it is a link that
 * leaves the project (`link_outside_project`), or it is no regular file or
 * could not be read (`not_readable`).
 */
export type ManifestCause =
  "not_json" | "too_large" | "link_outside_project" | "not_readable";

/**
 * ManifestRead is what readManifest found. An unreadable manifest of a file
 * cause carries the error that the capped reader (readCapped) throws for the
 * same file: errTooLarge, errNotRegular or a path error with the system's
 * words. An unreadable manifest that is no JSON carries its text, so that a
 * parser can say where it breaks.
 */
export type ManifestRead =
  /** data is the manifest's JSON text, without a byte order mark. */
  | { readonly kind: "ok"; readonly data: Uint8Array }
  | {
      readonly kind: "unreadable";
      readonly cause: "not_json";
      readonly data: Uint8Array;
    }
  | {
      readonly kind: "unreadable";
      readonly cause: Exclude<ManifestCause, "not_json">;
      readonly error: Error;
    };

// causeWords are the fixed words of each cause in the Report.
const causeWords: Record<ManifestCause, string> = {
  not_json:
    "it is not strict JSON, which npm requires (no comments, no trailing commas, one object)",
  too_large: `it is larger than ${String(maxProjectFileBytes >> 20)} MiB`,
  link_outside_project:
    "it is a symbolic link to a file outside the project, which js-prueffactory does not read",
  not_readable:
    "it is not a regular file, or it could not be read, which js-prueffactory needs",
};

/**
 * readManifest reads the package.json in a folder of the Snapshot at root:
 * folder is relative to root ("." for the root itself) or an absolute path
 * below it, as Discovery holds them. It never throws.
 */
export function readManifest(root: string, folder: string): ManifestRead {
  const rel = join(
    isAbs(folder) ? relIn(root, folder) : folder,
    "package.json",
  );
  const read = readGuarded(root, rel, {
    limit: maxProjectFileBytes,
    over: "refuse",
  });
  if (read.kind !== "ok") {
    return {
      kind: "unreadable",
      cause:
        read.kind === "outside"
          ? "link_outside_project"
          : read.kind === "too_large"
            ? "too_large"
            : "not_readable",
      error: refusalError(root, rel, read),
    };
  }
  let data: Uint8Array = read.data;
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    data = data.subarray(3);
  }
  return isJSONObject(data)
    ? { kind: "ok", data }
    : { kind: "unreadable", cause: "not_json", data };
}

// isJSONObject says whether the bytes are one strict JSON object. checkValid
// keeps its open objects and arrays on its own stack and stops at the depth
// of 10,000 that Go's reader allows, so a hostile manifest costs neither the
// call stack nor a parsed copy of itself.
function isJSONObject(data: Uint8Array): boolean {
  if (checkValid(data) !== undefined) return false;
  for (const byte of data) {
    // JSON's four white space bytes.
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      continue;
    }
    return byte === 0x7b;
  }
  return false;
}

/**
 * unreadableManifest is what the package says about a manifest that cannot
 * be read: the Limitation and the reason a Suite Check gives for the package.
 * folder is the package's path below the project, "." for the root.
 */
export function unreadableManifest(
  folder: string,
  cause: ManifestCause,
): {
  limitation: { reason_code: ReasonCode; message: string };
  unsupported: { code: ReasonCode; reason: string };
} {
  const file = folder === "." ? "package.json" : `${folder}/package.json`;
  const what = `${shownPath(file)} cannot be read (${cause}): ${causeWords[cause]}`;
  return {
    limitation: {
      reason_code: manifestUnreadableCode,
      message: `${what}. No test script, Node version, dependency or build step was taken from it.`,
    },
    unsupported: {
      code: manifestUnreadableCode,
      reason: `${what}, so the package's test script cannot be read`,
    },
  };
}
