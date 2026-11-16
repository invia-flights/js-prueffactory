// Package snapshot takes the Snapshot of the Original: a hashed, host-side
// copy of its files that Checks work from, and the final re-hash that proves
// the Original was not modified. It never writes to the Original.
//
// The copy and the final comparison are asynchronous: they look at the signal
// of the Run between files and after every 8 MiB inside a file, and they give
// the event loop a turn there, so an interrupt or the end of the Budget stops
// them within a fraction of a second. Before a byte is copied, a walk adds up
// the sizes of the files that will be copied and refuses a project above the
// limit.
//
// Paths are held as byte strings (see gocompat/os.ts): Go keeps file names as
// bytes, hashes those bytes and sorts by them, and a name that is not valid
// UTF-8 must not be lost. Texts leave this module as Go would print them.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { Dirent, Stats } from "node:fs";
import type { Writable } from "node:stream";

import { reasonOutsideRoot } from "../checks/readcap.ts";
import { symlinkLoop, symlinkUnreadable } from "../resultset/reason_codes.ts";
import { shownPath } from "../checks/shown_text.ts";
import {
  byteString,
  errnoText,
  fromByteString,
  fsPath,
  GoError,
  isNotExist,
  pathError,
  readFailure,
} from "../gocompat/os.ts";
import { rel } from "../gocompat/filepath.ts";
import { clean, dir, isAbs, join } from "../gocompat/path.ts";
import { Pace } from "../pace/pace.ts";
import { TarWriter } from "../tarwriter/tarwriter.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";

// Algorithm is the ID of the hashing algorithm recorded in the Report.
export const Algorithm = "sorted-path-sha256-v1";

// Options adjusts what a Snapshot contains.
export interface Options {
  // excludeAbs lists absolute folders inside the root to leave out, such as
  // an explicit report folder. The caller resolves symlinks before passing
  // them.
  readonly excludeAbs?: readonly string[];
  // signal ends the copy or the comparison: it rejects with an
  // AbortedError. Without one, nothing stops them.
  readonly signal?: AbortSignal;
  // maxBytes is the most that take copies, in bytes of regular files without
  // node_modules and .git. Without one, take copies any size.
  readonly maxBytes?: number;
}

// AbortedError is what take and compare reject with when the signal of the
// options ended. The caller says why it ended.
export class AbortedError extends Error {
  constructor() {
    super("the Snapshot work was stopped by its signal");
    this.name = "AbortedError";
  }
}

// TooLargeError is what take rejects with when the project holds more than
// the limit. Nothing was copied.
export class TooLargeError extends Error {
  readonly bytes: number;
  readonly limit: number;
  constructor(bytes: number, limit: number) {
    super(
      `the project holds ${gibibytes(bytes)} GiB without node_modules and .git; a Run copies it and accepts at most ${gibibytes(limit)} GiB`,
    );
    this.name = "TooLargeError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

// gibibytes writes a size in GiB with two significant digits, rounded up: a
// project that is over the limit never reads as exactly the limit.
function gibibytes(bytes: number): string {
  const n = bytes / 1024 ** 3;
  if (n <= 0) return "0";
  const scale = 10 ** (1 - Math.floor(Math.log10(n)));
  return String(Number((Math.ceil(n * scale) / scale).toPrecision(2)));
}

// pathsPerTurn is how many paths the comparison looks at between two looks at
// the signal.
const pathsPerTurn = 256;

// hiddenBelow makes the test of compare for a path whose folder, or a folder
// above it, could not be read now: what lies below such a folder was not
// looked at. The work is linear in the length of the paths: a folder is looked
// up once, and its verdict (and that of the folders between it and the first
// one that is known) is kept, so a path costs one look-up of its own folder.
function hiddenBelow(unreadable: ReadonlySet<string>): (p: string) => boolean {
  if (unreadable.size === 0) return () => false;
  const everything = unreadable.has(".");
  const verdicts = new Map<string, boolean>();
  const folderHidden = (folder: string): boolean => {
    const unknown: string[] = [];
    let verdict = false;
    for (let at = folder; ;) {
      const known = verdicts.get(at);
      if (known !== undefined) {
        verdict = known;
        break;
      }
      if (unreadable.has(at)) {
        verdict = true;
        break;
      }
      unknown.push(at);
      const slash = at.lastIndexOf("/");
      if (slash < 0) break;
      at = at.slice(0, slash);
    }
    for (const f of unknown) verdicts.set(f, verdict);
    return verdict;
  };
  return (p) => {
    if (everything) return true;
    const slash = p.lastIndexOf("/");
    return slash >= 0 && folderHidden(p.slice(0, slash));
  };
}

// Comparison is what Snapshot.compare found.
export interface Comparison {
  // changed holds the relative paths that differ from the Snapshot.
  readonly changed: string[];
  // unreadable holds the relative paths of folders that could not be read, so
  // what lies below them was not compared.
  readonly unreadable: string[];
}

// Limitation is something the Snapshot could not take over.
export interface Limitation {
  readonly code: ReasonCode;
  readonly message: string;
  readonly path: string; // relative to the root, "/" separators
}

// Snapshot is the identified state of the Original's files.
export class Snapshot {
  // dir is the host-side copy. remove deletes it.
  readonly dir: string;
  readonly algorithm = Algorithm;
  // hash is the SHA-256 over the sorted entry hashes, as hex.
  readonly hash: string;
  readonly fileCount: number;
  // excluded names what was left out by rule: "node_modules/" and ".git" at
  // any depth, and every explicit exclusion as a root-relative
  // path.
  readonly excluded: string[];
  readonly limitations: Limitation[];

  readonly #entries: ReadonlyMap<string, string>; // relative path (bytes) -> entry hash, hex
  readonly #states: ReadonlyMap<string, string>; // relative path (bytes) -> type and permission bits

  constructor(dest: string, sc: ScanResult, excluded: string[]) {
    this.dir = dest;
    this.hash = sc.hash;
    this.fileCount = sc.entries.size;
    this.excluded = excluded;
    this.limitations = sc.limitations;
    this.#entries = sc.entries;
    this.#states = sc.states;
  }

  // compare looks at the Original again with the same exclusions and returns
  // what differs from the Snapshot. It covers, for every path the Snapshot
  // reads (and for the folders and special files it does not copy), the type,
  // all permission bits and the content, so an added or removed empty folder,
  // a new FIFO and a mode change from 644 to 666 count. node_modules, .git at
  // any depth and the explicit exclusions are not compared. A folder that
  // cannot be read now is named in `unreadable`: what lies below it was not
  // looked at, so no path below it is called changed. Both lists are sorted
  // by the bytes of the paths.
  async compare(root: string, opts: Options = {}): Promise<Comparison> {
    const now = await scan(root, opts, "");
    const unreadable = new Set(now.unreadable);
    const hidden = hiddenBelow(unreadable);
    const pacer = pacerOf(opts.signal);
    const changed = new Set<string>();
    // The maps hold every path of the project, so the loops watch the signal
    // and give the event loop a turn, like the walk does. A turn is asked for
    // every few hundred paths: one path costs microseconds.
    let n = 0;
    const turn = async (): Promise<void> => {
      if (++n % pathsPerTurn === 0) await pacer.next();
    };
    const differ = async (
      before: ReadonlyMap<string, string>,
      after: ReadonlyMap<string, string>,
    ): Promise<void> => {
      for (const [p, v] of before) {
        await turn();
        if (after.get(p) !== v && !hidden(p)) changed.add(p);
      }
      for (const p of after.keys()) {
        await turn();
        if (!before.has(p)) changed.add(p);
      }
    };
    await differ(this.#entries, now.entries);
    await differ(this.#states, now.states);
    return {
      changed: [...changed].sort(byteOrder).map(fromByteString),
      unreadable: [...unreadable].sort(byteOrder).map(fromByteString),
    };
  }

  // writeTar writes the copy as a tar archive to out and ends out. Entries
  // are owned by root, files have mode 0644 or 0755 and no timestamps, so
  // the archive depends only on what the Snapshot hash covers. This is the
  // only way the Snapshot reaches Docker (driver.putTar). Names and link
  // targets are written as their bytes, also where they are not valid UTF-8,
  // so the volume holds exactly the paths the hash covers.
  async writeTar(out: Writable): Promise<void> {
    const tw = new TarWriter(out);
    try {
      const top = byteString(this.dir);
      const entries: [string, Dirent<Buffer>][] = [];
      walkCopy(top, "", entries);
      for (const [relB, d] of entries) {
        const path = top + "/" + relB;
        const name = fsPath(relB);
        if (d.isDirectory()) {
          await tw.writeHeader({
            type: "directory",
            name: fsPath(relB + "/"),
            mode: 0o755,
          });
        } else if (d.isSymbolicLink()) {
          let target: Buffer;
          try {
            target = readlinkSync(fsPath(path), { encoding: "buffer" });
          } catch (err) {
            throw pathError("readlink", fromByteString(path), err);
          }
          await tw.writeHeader({
            type: "symlink",
            name,
            linkname: target,
            mode: 0o777,
          });
        } else if (d.isFile()) {
          await writeFileEntry(tw, path, name);
        }
      }
      await tw.close();
    } catch (err) {
      tw.abort(err);
      throw err;
    }
  }
}

// take copies the files of root into dest, which must not exist yet or be
// empty. The root must already be resolved (no symlinks in its own path).
// With maxBytes it first adds up the sizes of the files it would copy and
// rejects with a TooLargeError, before anything is written, when they are
// more. It rejects with an AbortedError when the signal ends, and then
// removes what it copied.
export async function take(
  root: string,
  dest: string,
  opts: Options = {},
): Promise<Snapshot> {
  const pacer = pacerOf(opts.signal);
  if (opts.maxBytes !== undefined) {
    const bytes = await measure(root, opts, pacer);
    if (bytes > opts.maxBytes) throw new TooLargeError(bytes, opts.maxBytes);
  }
  try {
    mkdirSync(dest, { recursive: true, mode: 0o755 });
  } catch (err) {
    throw pathError("mkdir", errPath(err) ?? dest, err);
  }
  let sc: ScanResult;
  try {
    sc = await scan(root, opts, dest);
  } catch (err) {
    rmSync(dest, { recursive: true, force: true });
    throw err instanceof GoError
      ? new GoError(fromByteString(err.message), err.notExist)
      : err;
  }
  const excluded = ["node_modules/", ".git"];
  for (const abs of opts.excludeAbs ?? []) {
    const r = rel(root, abs);
    if (r !== undefined && !r.startsWith("..")) excluded.push(r);
  }
  return new Snapshot(dest, sc, excluded);
}

interface ScanResult {
  hash: string;
  entries: Map<string, string>;
  // states maps every path the walk kept or noticed (also a folder and a
  // special file) to its type and permission bits, for the unchanged-check.
  // The hash of the Snapshot does not cover it.
  states: Map<string, string>;
  // unreadable holds the folders that could not be listed, as byte strings.
  unreadable: string[];
  limitations: Limitation[];
}

// Kind is what a directory entry is, as Go's fs.DirEntry.Type tells.
interface Kind {
  readonly dir: boolean;
  readonly symlink: boolean;
  readonly regular: boolean;
  // mode is the type as fs.FileMode.String prints it, for special files.
  readonly mode: string;
}

function kindOf(d: Dirent<Buffer> | Stats): Kind {
  const mode = d.isFIFO()
    ? "p---------"
    : d.isSocket()
      ? "S---------"
      : d.isCharacterDevice()
        ? "Dc---------"
        : d.isBlockDevice()
          ? "D---------"
          : "?---------";
  return {
    dir: d.isDirectory(),
    symlink: d.isSymbolicLink(),
    regular: d.isFile(),
    mode,
  };
}

const skipDir = Symbol("skipDir");

// checkEveryBytes is how much of one file is read between two looks at the
// signal.
const checkEveryBytes = 8 * 1024 * 1024;

// scan walks root once, in the order of filepath.WalkDir (each folder's
// names sorted by their bytes). With a non-empty dest it also copies what it
// keeps.
async function scan(
  rootText: string,
  opts: Options,
  destText: string,
): Promise<ScanResult> {
  const pacer = pacerOf(opts.signal);
  const root = byteString(rootText);
  const dest = destText === "" ? "" : byteString(destText);
  const entries = new Map<string, string>();
  const states = new Map<string, string>();
  const unreadable: string[] = [];
  const limitations: Limitation[] = [];
  const excluded = new Set(
    (opts.excludeAbs ?? []).map((abs) => byteString(clean(abs))),
  );
  const limit = (code: ReasonCode, message: string, path: string) => {
    limitations.push({ code, message, path });
  };

  const visit: Visit = async (path, d, err) => {
    await pacer.next();
    const r = rel(root, path) ?? path;
    if (err !== null) {
      // err names the path it failed on, as the system call wrote it; the
      // Limitation names the path below the root and the reason only.
      limit(
        "unreadable_path",
        `cannot read ${shownRel(r)}: ${readFailure(err)}`,
        r,
      );
      if (d?.dir) {
        unreadable.push(r);
        return skipDir;
      }
      return undefined;
    }
    if (r === "." || d === null) return undefined;
    if (d.dir) {
      if (
        basename(path) === "node_modules" ||
        basename(path) === ".git" ||
        excluded.has(path)
      ) {
        return skipDir;
      }
      states.set(r, stateOf(path, "dir"));
      if (dest !== "") mkdirAll(join(dest, r));
      return undefined;
    }
    // A .git file (as in worktrees and submodules) or a link of that name, at
    // any depth, is repository data and is left out like a .git folder.
    if (basename(path) === ".git") return undefined;
    if (d.symlink) {
      const link = linkTarget(root, path);
      if ("why" in link) {
        limit(
          link.code,
          `symlink ${shownRel(r)} ${link.why} and was left out`,
          r,
        );
        return undefined;
      }
      entries.set(r, entryHash(r, "symlink", false, link.target));
      states.set(r, "symlink");
      if (dest !== "") {
        const to = join(dest, r);
        try {
          symlinkSync(fsPath(link.target), fsPath(to));
        } catch (e) {
          // Go's *os.LinkError.
          throw new GoError(`symlink ${link.target} ${to}: ${errnoText(e)}`);
        }
      }
    } else if (d.regular) {
      states.set(r, stateOf(path, "file"));
      await addFile(path, r, dest, entries, limit, pacer);
    } else {
      states.set(r, stateOf(path, d.mode));
      limit(
        "special_file",
        `${shownRel(r)} is a special file (${d.mode}) and was left out`,
        r,
      );
    }
    return undefined;
  };

  await walkDir(root, visit);

  const paths = [...entries.keys()].sort(byteOrder);
  const h = createHash("sha256");
  for (const p of paths) h.update(Buffer.from(entries.get(p) ?? "", "hex"));
  limitations.sort((a, b) => byteOrder(a.path, b.path));
  return {
    hash: h.digest("hex"),
    entries,
    states,
    unreadable,
    limitations: limitations.map((l) => ({
      code: l.code,
      message: fromByteString(l.message),
      path: fromByteString(l.path),
    })),
  };
}

// stateOf is the type and all permission bits (including setuid, setgid and
// the sticky bit) of the entry at path, as one string. An entry that cannot be
// looked at has the state "unknown", so it compares equal to itself only.
function stateOf(path: string, type: string): string {
  try {
    return `${type} ${(lstatSync(fsPath(path)).mode & 0o7777).toString(8)}`;
  } catch {
    return `${type} unknown`;
  }
}

type Visit = (
  path: string,
  d: Kind | null,
  err: GoError | null,
) => Promise<typeof skipDir | undefined>;

// walkDir is filepath.WalkDir over byte-string paths.
async function walkDir(root: string, visit: Visit): Promise<void> {
  let st: Stats;
  try {
    st = lstatSync(fsPath(root));
  } catch (err) {
    await visit(root, null, pathError("lstat", root, err));
    return;
  }
  await walkEntry(root, kindOf(st), visit);
}

async function walkEntry(path: string, d: Kind, visit: Visit): Promise<void> {
  if ((await visit(path, d, null)) === skipDir || !d.dir) return;
  let list: Dirent<Buffer>[];
  try {
    list = readdirSync(fsPath(path), {
      withFileTypes: true,
      encoding: "buffer",
    });
  } catch (err) {
    if ((await visit(path, d, pathError("open", path, err))) === skipDir)
      return;
    list = [];
  }
  const named = list.map((e) => [e.name.toString("latin1"), e] as const);
  named.sort(([a], [b]) => byteOrder(a, b));
  for (const [name, e] of named) {
    await walkEntry(join(path, name), kindOf(e), visit);
  }
}

// measure adds up the sizes of the regular files that take would copy: the
// same walk and the same exclusions, but no content is read.
async function measure(
  rootText: string,
  opts: Options,
  pacer: Pace,
): Promise<number> {
  const root = byteString(rootText);
  const excluded = new Set(
    (opts.excludeAbs ?? []).map((abs) => byteString(clean(abs))),
  );
  let total = 0;
  await walkDir(root, async (path, d, err) => {
    await pacer.next();
    if (err !== null || d === null) return d?.dir ? skipDir : undefined;
    const r = rel(root, path) ?? path;
    if (r === ".") return undefined;
    if (d.dir) {
      return basename(path) === "node_modules" ||
        basename(path) === ".git" ||
        excluded.has(path)
        ? skipDir
        : undefined;
    }
    if (d.regular && basename(path) !== ".git") {
      try {
        total += lstatSync(fsPath(path)).size;
      } catch {
        // the copy reports a file it cannot read
      }
    }
    return undefined;
  });
  return total;
}

// pacerOf is how the copy and the comparison look at their signal: next
// gives the event loop a turn when it has been more than a few milliseconds
// since the last one (always with force) and rejects when the signal ended.
function pacerOf(signal: AbortSignal | undefined): Pace {
  return new Pace(signal, 5, () => new AbortedError());
}

// walkCopy lists the entries below dir (a byte string), sorted, with their
// paths relative to top.
function walkCopy(
  top: string,
  relDir: string,
  out: [string, Dirent<Buffer>][],
): void {
  const at = relDir === "" ? top : top + "/" + relDir;
  let list: Dirent<Buffer>[];
  try {
    list = readdirSync(fsPath(at), { withFileTypes: true, encoding: "buffer" });
  } catch (err) {
    throw pathError("open", fromByteString(at), err);
  }
  const named = list.map((e) => [e.name.toString("latin1"), e] as const);
  named.sort(([a], [b]) => byteOrder(a, b));
  for (const [name, e] of named) {
    const r = relDir === "" ? name : relDir + "/" + name;
    out.push([r, e]);
    if (e.isDirectory()) walkCopy(top, r, out);
  }
}

async function writeFileEntry(
  tw: TarWriter,
  path: string,
  name: Buffer,
): Promise<void> {
  let st: Stats;
  try {
    st = statSync(fsPath(path));
  } catch (err) {
    throw pathError("stat", fromByteString(path), err);
  }
  const mode = (st.mode & 0o100) !== 0 ? 0o755 : 0o644;
  await tw.writeHeader({ type: "file", name, mode, size: st.size });
  let fd: number;
  try {
    fd = openSync(fsPath(path), "r");
  } catch (err) {
    throw pathError("open", fromByteString(path), err);
  }
  try {
    let left = st.size;
    while (left > 0) {
      const buf = Buffer.alloc(Math.min(left, 1 << 20));
      const n = readSync(fd, buf);
      if (n === 0) break; // the writer reports the missing bytes
      left -= n;
      await tw.write(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

async function addFile(
  path: string,
  r: string,
  dest: string,
  entries: Map<string, string>,
  limit: (code: ReasonCode, message: string, path: string) => void,
  pacer: Pace,
): Promise<void> {
  // No message names a path of the machine, the Original's or the copy's: a
  // Limitation shows the path below the root, as shownRel shows it, and the
  // reason of the failed system call without its path.
  const failed = (err: unknown): GoError =>
    new GoError(readFailure(err), isNotExist(err), readFailure(err));
  const unreadable = (err: GoError) => {
    limit("unreadable_path", `cannot read ${shownRel(r)}: ${err.message}`, r);
  };
  let st: Stats;
  try {
    st = statSync(fsPath(path));
  } catch (err) {
    unreadable(failed(err));
    return;
  }
  let fd: number;
  try {
    fd = openSync(fsPath(path), "r");
  } catch (err) {
    unreadable(failed(err));
    return;
  }
  try {
    const exec = (st.mode & 0o100) !== 0;
    const mode = exec ? 0o755 : 0o644;
    const sum = createHash("sha256");
    let out = -1;
    const outPath = dest === "" ? "" : join(dest, r);
    if (dest !== "") {
      try {
        out = openSync(fsPath(outPath), "wx", mode);
      } catch (err) {
        throw pathError("open", outPath, err);
      }
    }
    let copyErr: GoError | undefined;
    const buf = Buffer.alloc(64 << 10);
    let sinceCheck = 0;
    for (;;) {
      if (sinceCheck >= checkEveryBytes) {
        sinceCheck = 0;
        await pacer.next(true);
      }
      let n: number;
      try {
        n = readSync(fd, buf);
      } catch (err) {
        copyErr = failed(err);
        break;
      }
      if (n === 0) break;
      sinceCheck += n;
      sum.update(buf.subarray(0, n));
      if (out >= 0) {
        try {
          for (let off = 0; off < n;) off += writeSync(out, buf, off, n - off);
        } catch (err) {
          copyErr = failed(err);
          break;
        }
      }
    }
    if (out >= 0) {
      try {
        closeSync(out);
      } catch (err) {
        copyErr ??= failed(err);
      }
      // openSync applies the umask, so set the bits explicitly.
      try {
        chmodSync(fsPath(outPath), mode);
      } catch {
        // as in Go, a failed chmod is not an error
      }
    }
    if (copyErr !== undefined) {
      if (out >= 0) {
        try {
          unlinkSync(fsPath(outPath));
        } catch {
          // as in Go
        }
      }
      unreadable(copyErr);
      return;
    }
    entries.set(r, entryHash(r, "file", exec, sum.digest("hex")));
  } finally {
    closeSync(fd);
  }
}

// entryHash is the hash of one entry: path, type, executable bit and either
// the content SHA-256 or the link target. path and value are byte strings.
function entryHash(
  path: string,
  typ: string,
  exec: boolean,
  value: string,
): string {
  return createHash("sha256")
    .update(
      Buffer.from(
        `${path}\x00${typ}\x00${exec ? "1" : "0"}\x00${value}`,
        "latin1",
      ),
    )
    .digest("hex");
}

// linkTarget decides whether a symlink may be kept. It returns the target as
// it is written into the copy: relative links stay as they are and absolute
// links into the root become relative ones. A link is kept only when the file
// system, walking it, stays inside the root (see walkLink); any other link is
// refused so the tool never reads files outside the Original. A refused link
// has the code of its reason: a link that leaves the project, a link loop or a
// link that cannot be read or resolved (see LinkRefused).
function linkTarget(
  root: string,
  path: string,
): { target: string } | LinkRefused {
  let raw: string;
  try {
    raw = readlinkSync(fsPath(path), { encoding: "buffer" }).toString("latin1");
  } catch (err) {
    return {
      code: symlinkUnreadable,
      why: "cannot be read: " + shownError(root, "readlink", path, err).message,
    };
  }
  const walked = walkLink(root, dir(path), raw);
  if ("why" in walked) return walked;
  if (isAbs(raw)) {
    // An absolute link may name the root by another route, such as an alias
    // of it. Inside is decided on the resolved path, and the copy gets a
    // link to that path, relative to the link's own folder.
    const r = rel(dir(path), walked.final);
    if (r === undefined) {
      return { code: symlinkUnreadable, why: "cannot be made relative" };
    }
    return { target: r };
  }
  return { target: raw };
}

// LinkRefused says why a link is left out of the Snapshot, and with which
// Limitation code: `symlink_outside_root` for a link that leaves the project,
// `symlink_loop` for a link that leads back to itself, `symlink_unreadable`
// for a link that cannot be read or resolved. why is the sentence of the
// Limitation's message.
interface LinkRefused {
  readonly code: ReasonCode;
  readonly why: string;
}

// maxLinks is how many links one walk follows before it gives up, as
// filepath.EvalSymlinks does.
const maxLinks = 255;

// walkLink resolves the target raw of a link that lies in the real folder
// from, the way the file system does: element by element, with every link on
// the way followed before the next element applies, so ".." after a link
// leaves the folder the link points to, not the folder it lies in. The root
// is real (it holds no link). A relative link is copied as written, so each
// place its walk stands in must lie inside the root, or the copy would point
// somewhere else. The walk of an absolute link starts at "/" and only its
// final place counts. When a relative walk follows an absolute link on its
// way, the way down from "/" to the root cannot be inside, so the check starts
// again with the first place inside the root, and from there on every place
// counts: a walk that leaves the root again is refused, also when it comes
// back. A target that does not exist ends the walk, and the rest of it is
// read as text, place by place under the same rule. final is the resolved
// path.
function walkLink(
  root: string,
  from: string,
  raw: string,
): { final: string } | LinkRefused {
  const outside: LinkRefused = {
    code: reasonOutsideRoot,
    why: "points outside the project",
  };
  let dest = isAbs(raw) ? "/" : from;
  const strict = !isAbs(raw);
  // entering: the walk follows an absolute link and has not reached the root
  let entering = false;
  // stays says whether the walk may stand in p
  const stays = (p: string): boolean => {
    if (!strict) return true;
    if (within(root, p)) {
      entering = false;
      return true;
    }
    return entering;
  };
  let rest = raw;
  let links = 0;
  for (;;) {
    let start = 0;
    while (start < rest.length && rest[start] === "/") start++;
    let end = start;
    while (end < rest.length && rest[end] !== "/") end++;
    if (end === start) break;
    const elem = rest.slice(start, end);
    rest = rest.slice(end);
    if (elem === ".") continue;
    if (elem === "..") {
      dest = parentOf(dest);
      if (!stays(dest)) return outside;
      continue;
    }
    dest = join(dest, elem);
    if (!stays(dest)) return outside;
    let isLink: boolean;
    let isDir: boolean;
    try {
      const st = lstatSync(fsPath(dest));
      isLink = st.isSymbolicLink();
      isDir = st.isDirectory();
    } catch (err) {
      if (!isNotExist(err)) {
        return {
          code: symlinkUnreadable,
          why:
            "cannot be resolved: " +
            shownError(root, "lstat", dest, err).message,
        };
      }
      // nothing exists below here, so no link can come: the rest is text
      for (const tail of rest.split("/")) {
        if (tail === "" || tail === ".") continue;
        dest = tail === ".." ? parentOf(dest) : join(dest, tail);
        if (!stays(dest)) return outside;
      }
      return within(root, dest) ? { final: dest } : outside;
    }
    if (!isLink) {
      if (!isDir && rest !== "") {
        return {
          code: symlinkUnreadable,
          why: "cannot be resolved: not a directory",
        };
      }
      continue;
    }
    links++;
    if (links > maxLinks) {
      return {
        code: symlinkLoop,
        why: "cannot be resolved: EvalSymlinks: too many links",
      };
    }
    let target: string;
    try {
      target = readlinkSync(fsPath(dest), { encoding: "buffer" }).toString(
        "latin1",
      );
    } catch (err) {
      return {
        code: symlinkUnreadable,
        why:
          "cannot be resolved: " +
          shownError(root, "readlink", dest, err).message,
      };
    }
    rest = target + rest;
    if (isAbs(target)) {
      dest = "/";
      entering = strict;
    } else {
      dest = parentOf(dest);
    }
  }
  const final = clean(dest);
  return within(root, final) ? { final } : outside;
}

// unusualPath stands in a Limitation's message for a path that is not
// harmless. The real path is in the Limitation's path field, which the Report
// marks as project text.
const unusualPath = "(path with unusual characters)";

// shownRel is the path r, relative to the root, as a Limitation's message may
// show it: as it is when it looks harmless, otherwise a placeholder.
function shownRel(r: string): string {
  return shownPath(r) === r ? r : unusualPath;
}

// shownAt is the absolute path p as a message may show it: its path below the
// root when that looks harmless, otherwise a placeholder, never a path of the
// machine. A path outside the root has no harmless name: it comes from the
// text of a link.
function shownAt(root: string, p: string): string {
  const r = rel(root, p);
  return r !== undefined && within(root, p) && shownPath(r) === r
    ? r
    : unusualPath;
}

// shownError is pathError with the path shown as shownAt shows it.
function shownError(
  root: string,
  op: string,
  p: string,
  err: unknown,
): GoError {
  return new GoError(
    `${op} ${shownAt(root, p)}: ${readFailure(err)}`,
    isNotExist(err),
  );
}

// parentOf is the folder of an absolute path; "/" has no other.
function parentOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

function within(root: string, p: string): boolean {
  const r = rel(root, p);
  return r !== undefined && r !== ".." && !r.startsWith("../");
}

// mkdirAll is os.MkdirAll for a byte-string path.
function mkdirAll(path: string): void {
  try {
    mkdirSync(fsPath(path), { recursive: true, mode: 0o755 });
  } catch (err) {
    throw pathError("mkdir", path, err);
  }
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

// byteOrder compares byte strings: with one character per byte, code unit
// order is byte order.
function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errPath(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "path" in err) {
    const p = err.path;
    if (typeof p === "string") return p;
  }
  return undefined;
}
