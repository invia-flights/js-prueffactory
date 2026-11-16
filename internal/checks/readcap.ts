// Host-side reads of project files.
//
// The Snapshot is a copy of untrusted input. Every read of one of its files
// by a native Check, by the reader of compose includes and by the file hash
// goes through readGuarded (internal/safefile does the work), and so does
// every read of Discovery (compose, .env, Node version files, Service
// references, configs) and of redaction (.npmrc and env files). A test
// (guarded_reader_rule.test.ts) fails for a module of the tool that reads a
// file or checks a link with Node's file functions and is not on its
// allowlist, so no module decides the link question for itself.
//
// The reader takes the Snapshot root and a path relative to it, resolves the path
// (every link in it, not only the last element), refuses a result outside
// the root, opens without following a link and without blocking, accepts a
// regular file only and holds the caller's size cap. A link that stays inside
// the root is followed. A refused read is treated like a file that is not
// regular, and the Report names the path in a `symlink_outside_root`
// Limitation (see outsideReadLimitations). A file that is over the cap is
// not read: the Check names it in a Limitation and goes on.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, readSync } from "node:fs";
import { relative, resolve } from "node:path";

import { errnoCode, pathError } from "../gocompat/os.ts";
import { join } from "../gocompat/path.ts";
import type { Limitation } from "../resultset/types.ts";
import {
  lookRegular,
  openRegular,
  readRegular,
  type Opened,
  type ReadOutcome,
  type Refused,
} from "../safefile/safefile.ts";
import { cutList } from "./cut_text.ts";
import { shownPath } from "./shown_text.ts";

/**
 * maxProjectFileBytes is the size above which a native Check does not read a
 * project file into memory.
 */
export const maxProjectFileBytes = 16 << 20;

/**
 * reasonTooLarge is the Limitation code for files left unread because of
 * maxProjectFileBytes.
 */
export const reasonTooLarge = "files_too_large_to_read";

/**
 * tooLargeLimitation names the files a Check left unread because of their
 * size, at most 20 of them, or returns nothing when there are none.
 */
export function tooLargeLimitation(
  checkID: string,
  paths: readonly string[],
): Limitation[] {
  if (paths.length === 0) {
    return [];
  }
  return [
    {
      reason_code: reasonTooLarge,
      message: `${String(paths.length)} file(s) are over ${String(maxProjectFileBytes >> 20)} MiB and were not read: ${cutList(paths.map(shownPath), 20).join(", ")}`,
      check_id: checkID,
      path: null,
    },
  ];
}

/**
 * errNotRegular marks a project file that is a link out of the Snapshot or
 * another special file. Native Checks leave those alone: they never follow
 * links out of the Snapshot.
 */
export const errNotRegular = new Error("not a regular file");

/** errTooLarge marks a regular project file over maxProjectFileBytes. */
export const errTooLarge = new Error("file is over the size limit for reading");

/** reasonOutsideRoot is the Limitation code for a read the reader refused. */
export const reasonOutsideRoot = "symlink_outside_root";

// maxNamedRefusals is how many refused paths one Run names; the rest is
// counted in one more Limitation.
const maxNamedRefusals = 100;

interface Refusals {
  paths: Set<string>;
  more: number;
}

// refusals holds, by Snapshot root, the paths whose read the reader refused
// because the real path left the root. The engine takes them when it puts the
// Report together (outsideReadLimitations).
const refusals = new Map<string, Refusals>();

function noteOutside(root: string, rel: string): void {
  const key = resolve(root);
  let r = refusals.get(key);
  if (r === undefined) {
    r = { paths: new Set(), more: 0 };
    refusals.set(key, r);
  }
  if (r.paths.has(rel)) {
    return;
  }
  if (r.paths.size < maxNamedRefusals) {
    r.paths.add(rel);
  } else {
    r.more++;
  }
}

/**
 * outsideReadLimitations returns the `symlink_outside_root` Limitations for
 * the reads the reader refused under root, and forgets them. A cap of named
 * paths leaves one more Limitation with the number of the rest.
 */
export function outsideReadLimitations(root: string): Limitation[] {
  const key = resolve(root);
  const r = refusals.get(key);
  if (r === undefined) {
    return [];
  }
  refusals.delete(key);
  const out: Limitation[] = [...r.paths].map((path) => ({
    reason_code: reasonOutsideRoot,
    message: `${shownPath(path)} reaches a file outside the Snapshot through a symbolic link and was not read`,
    check_id: null,
    path,
  }));
  if (r.more > 0) {
    out.push({
      reason_code: reasonOutsideRoot,
      message: `${String(r.more)} further read(s) were refused for reaching a file outside the Snapshot`,
      check_id: null,
      path: null,
    });
  }
  return out;
}

/**
 * relIn is the path of abs relative to root, for a caller that holds the
 * absolute path of a folder in the Snapshot. A path that is not below root
 * gets a ".." start, and the reader refuses it.
 */
export function relIn(root: string, abs: string): string {
  return relative(root, abs);
}

/** GuardedOptions are the cap of one read and what happens above it. */
export interface GuardedOptions {
  /** limit is the size in bytes beyond which the file is too large (or cut). */
  limit: number;
  /** over says what a file larger than limit gives: refuse it, or its first limit bytes. */
  over: "refuse" | "truncate";
}

/**
 * readGuarded is the one reader of project files. It reads the regular file
 * at rel (relative to root, the Snapshot) as the options allow and says in
 * its outcome why a file was not read. An outcome "outside" has been noted
 * for the Report.
 */
export function readGuarded(
  root: string,
  rel: string,
  opts: GuardedOptions,
): ReadOutcome {
  const out = readRegular(join(root, rel), { ...opts, root });
  if (out.kind === "outside") {
    noteOutside(root, rel);
  }
  return out;
}

/**
 * openGuarded opens the regular file at rel under root for a reader that
 * streams or reads a part of it, by the rules of readGuarded and without a
 * size cap. The caller closes the descriptor of an "opened" outcome. An
 * outcome "outside" has been noted for the Report.
 */
export function openGuarded(root: string, rel: string): Opened | Refused {
  const opened = openRegular(join(root, rel), { root });
  if (opened.kind === "outside") {
    noteOutside(root, rel);
  }
  return opened;
}

// leadsNowhere says whether the last element of path is a link that cannot be
// resolved (it names nothing, or leads round in a circle): a file that is not
// regular, where a missing path is a missing file.
function leadsNowhere(path: string, error: unknown): boolean {
  if (errnoCode(error) === "ELOOP") {
    return true;
  }
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * refusalError turns an outcome without content into the error the callers
 * know: errNotRegular (also for a path that leaves the root), errTooLarge, and
 * Go's *PathError.
 */
export function refusalError(
  root: string,
  rel: string,
  out: Exclude<ReadOutcome, { kind: "ok" }>,
): Error {
  switch (out.kind) {
    case "outside":
    case "not_regular":
      return errNotRegular;
    case "too_large":
      return errTooLarge;
    case "failed":
      if (out.op === "realpath" && leadsNowhere(join(root, rel), out.error)) {
        return errNotRegular;
      }
      return pathError(
        out.op === "realpath" ? "lstat" : out.op,
        join(root, rel),
        out.error,
      );
  }
}

// throwRefused throws what refusalError says for an outcome without content.
function throwRefused(root: string, rel: string, out: ReadOutcome): never {
  if (out.kind === "ok") {
    throw new Error("a read with content is no refusal");
  }
  throw refusalError(root, rel, out);
}

/**
 * readCapped reads the regular file at rel under root, up to limit bytes. It
 * throws errNotRegular for a link out of the root or a special file,
 * errTooLarge for a file over the limit, and Go's *PathError when the file
 * cannot be read.
 */
export function readCapped(
  root: string,
  rel: string,
  limit: number,
): Uint8Array {
  const out = readGuarded(root, rel, { limit, over: "refuse" });
  if (out.kind !== "ok") {
    throwRefused(root, rel, out);
  }
  return out.data;
}

/**
 * readPrefix reads at most n bytes from the start of the regular file at rel
 * under root. It throws what readCapped throws, except errTooLarge.
 */
export function readPrefix(root: string, rel: string, n: number): Uint8Array {
  const out = readGuarded(root, rel, { limit: n, over: "truncate" });
  if (out.kind !== "ok") {
    throwRefused(root, rel, out);
  }
  return out.data;
}

/**
 * regularSize returns the size of the regular file at rel under root, or
 * undefined for a special file, a path that leaves the root and a path that
 * cannot be read (Go: an Lstat whose mode is not regular).
 */
export function regularSize(root: string, rel: string): number | undefined {
  const opened = openRegular(join(root, rel), { root });
  if (opened.kind === "outside") {
    noteOutside(root, rel);
  }
  if (opened.kind !== "opened") {
    return undefined;
  }
  closeSync(opened.fd);
  return opened.size;
}

/**
 * plainFileSize returns the size of the regular file at rel under root when
 * the path itself is not a link, or undefined for a link (to a file inside the
 * root or outside it), a special file and a path that cannot be read. A
 * Check that does not follow links at all asks this before it hands the path
 * on; the one place that tells a link from a file is this module, so no Check
 * looks at the path with lstat on its own.
 */
export function plainFileSize(root: string, rel: string): number | undefined {
  try {
    if (lstatSync(join(root, rel)).isSymbolicLink()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return regularSize(root, rel);
}

/**
 * readProjectFile reads a regular project file of at most
 * maxProjectFileBytes from the host-side Snapshot copy (Go: quality_size.go).
 * It throws errNotRegular, errTooLarge or Go's *PathError.
 */
export function readProjectFile(
  input: { readonly snapshotDir: string },
  rel: string,
): Uint8Array {
  return readCapped(input.snapshotDir, rel, maxProjectFileBytes);
}

// fileHashes caches sha256File: a Check that reports many Findings in one
// file would otherwise read that file once per Location. The key is the real
// path with the size and modification time of the state that was hashed.
const fileHashes = new Map<string, string>();

/**
 * sha256File streams the regular file at rel under root through SHA-256, by
 * the rules of readGuarded and without a size cap. A link that stays inside
 * the root hashes its target. It returns null for anything that is not a
 * regular file of the Snapshot, and for a read error.
 */
export function sha256File(root: string, rel: string): string | null {
  const looked = lookRegular(join(root, rel), { root });
  if (looked.kind === "outside") {
    noteOutside(root, rel);
  }
  if (looked.kind !== "regular") {
    return null;
  }
  const key = `${looked.resolved.toString()}\x00${String(looked.size)}\x00${String(looked.mtimeNs)}`;
  const known = fileHashes.get(key);
  if (known !== undefined) {
    return known;
  }
  const opened = openRegular(join(root, rel), { root });
  if (opened.kind === "outside") {
    noteOutside(root, rel);
  }
  if (opened.kind !== "opened") {
    return null;
  }
  const fd = opened.fd;
  try {
    const h = createHash("sha256");
    const buf = Buffer.alloc(1 << 20);
    for (;;) {
      const got = readSync(fd, buf, 0, buf.length, null);
      if (got === 0) {
        break;
      }
      h.update(buf.subarray(0, got));
    }
    const sum = h.digest("hex");
    fileHashes.set(key, sum);
    return sum;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
