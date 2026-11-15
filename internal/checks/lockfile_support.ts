// What the native lockfile Checks (security.integrity, security.licenses and
// package.install-scripts) share. They all read the Lock that
// internal/lockfile parses, report every package whose lockfile they cannot
// use as unsupported with the reason internal/lockfile gives, and point their
// Findings at the lockfile entry. The registry-data Checks read the lockfile
// through loadPackageLockfile too.
import { join as joinPath, resolve } from "node:path";

import type { Context, Project } from "../discovery/discovery.ts";
import type { Unsupported } from "../discovery/testcommand.ts";
import { join } from "../gocompat/path.ts";
import { compareBytes, toLower, trimQuotes } from "../gocompat/strings.ts";
import { toByteString } from "../gocompat/neturl.ts";
import { goString, trimSpaceBytes } from "../gocompat/utf8.ts";
import { NPM } from "../lockfile/detect.ts";
import { type Loaded, load } from "../lockfile/load.ts";
import type { Lock } from "../lockfile/lockfile.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  type Applicability,
  Applicable,
  ConfidenceConfirmed,
  type Finding,
  type FindingKind,
  type Location,
  NotApplicable,
  type Severity,
  StatusUnsupported,
} from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { type LineIndex, scanKeyLines } from "./lockfile_lines.ts";
import { readCapped, relIn } from "./readcap.ts";
import { shownLockKey } from "./shown_text.ts";
import { Turns } from "./turns.ts";

/**
 * lockfileApplicability is the Applicability of the lockfile Checks: they
 * examine the npm lockfile of a package. A package of another package manager
 * (a yarn, pnpm or Bun lockfile, or a `packageManager` field naming such a
 * manager) is applicable too: its Run ends unsupported with the reason of
 * package.install, so the Report shows that the Check did not look. A package
 * without any lockfile has nothing to examine, and package.manifest already
 * warns about the missing lockfile, so that is not a gap of these Checks.
 */
export function lockfileApplicability(
  id: string,
  c: Context,
): [Applicability, string] {
  if (c.package === null) {
    return [
      NotApplicable,
      id +
        " examines the lockfile of a package, and this is the project Context",
    ];
  }
  // A package whose manager nothing set is an npm package (discovery sets
  // npm then, where Go also accepts ""). A package.json that names another
  // manager makes the package that manager's even next to an npm lockfile.
  if (c.package.manager !== NPM) {
    return [Applicable, ""];
  }
  if (c.package.npmLockfile !== "") {
    return [Applicable, ""];
  }
  return [
    NotApplicable,
    id + " examines the npm lockfile, and this package has no lockfile",
  ];
}

/**
 * lockfileUnsupported is why the lockfile Checks cannot read a package, or
 * null when they can: the package is not an npm package and cannot be
 * installed, or its lockfile cannot be read on the host (it is over 16 MiB, is
 * no regular file, or the package.json is over 16 MiB).
 */
export function lockfileUnsupported(
  _p: Project,
  c: Context,
): Unsupported | null {
  const pkg = c.package;
  if (pkg === null) {
    return null;
  }
  return pkg.manager !== NPM ? pkg.installUnsupported : pkg.lockfileUnsupported;
}

/**
 * lockedOrInstalledUnsupported is why the Checks that read the lockfile, or
 * the one the install produces, cannot read a package: the lockfile cannot be
 * read on the host, or without one the package cannot be installed.
 */
export function lockedOrInstalledUnsupported(
  _p: Project,
  c: Context,
): Unsupported | null {
  const pkg = c.package;
  if (pkg === null) {
    return null;
  }
  return pkg.npmLockfile === ""
    ? pkg.installUnsupported
    : pkg.lockfileUnsupported;
}

/**
 * loadPackage reads the package.json and the lockfile of the package that a
 * Check runs in. The Run keeps the result for the Context, so that the
 * lockfile is read and parsed once, however many Checks read it (a Run
 * without shared results, as in some tests, reads it for each call). Callers
 * must not change what it returns.
 */
export function loadPackage(input: Input): Loaded {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("loadPackage needs a package Context");
  }
  const key = "loaded-package:" + input.context.id;
  const known = input.shared?.get(key);
  if (known?.[1] === true) {
    return known[0] as Loaded;
  }
  const loaded = load(input.snapshotDir, pkg.path);
  input.shared?.put(key, loaded);
  return loaded;
}

/**
 * PackageLockfile is the lockfile of the package that a lockfile Check runs
 * in (Go: packageLockfile).
 */
export class PackageLockfile {
  readonly input: Input;
  /** dir is the package folder in the Snapshot copy. */
  readonly dir: string;
  readonly loaded: Loaded;
  /** lock is the parsed, usable lockfile. */
  readonly lock: Lock;
  /** lockfilePath is the lockfile's path relative to the project root. */
  readonly lockfilePath: string;
  /** rawLock is the lockfile as read, or null when it could not be read. */
  readonly rawLock: Uint8Array | null;
  /** #lines is the line index of the lockfile, once there is one. */
  #lines: LineIndex | null = null;

  constructor(
    input: Input,
    dir: string,
    loaded: Loaded,
    lock: Lock,
    lockfilePath: string,
    rawLock: Uint8Array | null,
  ) {
    this.input = input;
    this.dir = dir;
    this.loaded = loaded;
    this.lock = lock;
    this.lockfilePath = lockfilePath;
    this.rawLock = rawLock;
  }

  /** packages is the parsed lockfile's map of entries. */
  get packages(): Lock["packages"] {
    return this.lock.packages;
  }

  /** keys returns the entry paths of the lockfile in byte order, without the root package. */
  keys(): string[] {
    return [...this.lock.packages.keys()]
      .filter((k) => k !== "")
      .sort(compareBytes);
  }

  /**
   * finding fills the fields every lockfile Finding shares. The message
   * names the entry in backticks first, so a reader and an agent see which
   * package it is about.
   */
  finding(
    checkID: string,
    rule: string,
    key: string,
    kind: FindingKind,
    sev: Severity,
    title: string,
    message: string,
  ): Finding {
    const input = this.input;
    // A project-controlled entry name stands in the message only when it
    // looks harmless; the real one then stays in untrusted Evidence.
    const shown = shownLockKey(key);
    return newFinding({
      check_id: checkID,
      context_id: input.context.id,
      rule_id: rule,
      fingerprint: newFingerprint(checkID, rule, this.lockfilePath, key),
      kind,
      severity: sev,
      confidence: ConfidenceConfirmed,
      title,
      message: `\`${shown}\` ${message}`,
      locations: [this.location(key)],
      evidence:
        shown === key ? [] : [untrusted("lockfile_entry", key, "lockfile")],
      reproduction: input.reproduction(checkID),
      limitations: [],
    });
  }

  /**
   * prepareLocations makes the line index of the lockfile, which location
   * reads. The Run keeps one per Context, however many Checks ask. The scan
   * gives the event loop a turn now and then and ends with the signal. A
   * Check that reports Findings calls it before the first one; without it,
   * location builds the index without a pause.
   */
  async prepareLocations(signal: AbortSignal): Promise<void> {
    const raw = this.rawLock;
    if (this.#lines !== null || raw === null) {
      return;
    }
    const build = async (s: AbortSignal): Promise<LineIndex> => {
      const turns = new Turns(s);
      const scan = scanKeyLines(raw, this.packages.keys());
      for (let step = scan.next(); ; step = scan.next()) {
        if (step.done === true) {
          return step.value;
        }
        await turns.next();
      }
    };
    const shared = this.input.shared;
    this.#lines =
      shared === null
        ? await build(signal)
        : await shared.do(signal, this.#sharedKey(), async (s) => [
            await build(s),
            true,
          ]);
  }

  #sharedKey(): string {
    return "lockfile-line-index:" + this.input.context.id;
  }

  /**
   * location points at the entry's line in the lockfile: the first place
   * the key appears as a JSON object key, with a byte column.
   */
  location(key: string): Location {
    const at = this.#index()?.get(key);
    return this.input.location(
      "primary",
      this.lockfilePath,
      at?.[0] ?? 0,
      at?.[1] ?? 0,
    );
  }

  #index(): LineIndex | null {
    if (this.#lines !== null || this.rawLock === null) {
      return this.#lines;
    }
    const shared = this.input.shared;
    const [known, ok] = shared?.get(this.#sharedKey()) ?? [undefined, false];
    if (ok) {
      this.#lines = known as LineIndex;
      return this.#lines;
    }
    // Nobody prepared the locations: scan to the end without a pause.
    const scan = scanKeyLines(this.rawLock, this.packages.keys());
    let step = scan.next();
    while (step.done !== true) {
      step = scan.next();
    }
    this.#lines = step.value;
    shared?.put(this.#sharedKey(), this.#lines);
    return this.#lines;
  }
}

/**
 * loadPackageLockfile reads the package's lockfile. When it cannot be used it
 * returns the Result the Check hands back: unsupported, with the reason code
 * and text of internal/lockfile. A version 1 lockfile, another package
 * manager and a missing or broken lockfile are all gaps of these Checks, not
 * defects: package.manifest reports the defects.
 */
export function loadPackageLockfile(
  input: Input,
): [PackageLockfile, null] | [null, Result] {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("loadPackageLockfile needs a package Context");
  }
  const dir =
    pkg.path === "." ? input.snapshotDir : join(input.snapshotDir, pkg.path);
  const loaded = loadPackage(input);
  if (loaded.lock === null) {
    // Not reachable by the contract of load, but never fail on it.
    const u = loaded.unsupported ?? {
      code: "no_lockfile",
      reason: "the package has no usable lockfile",
    };
    return [
      null,
      { status: StatusUnsupported, reasonCode: u.code, reason: u.reason },
    ];
  }
  return [
    new PackageLockfile(
      input,
      dir,
      loaded,
      loaded.lock,
      join(pkg.path, loaded.lockfileName),
      loaded.lockRaw,
    ),
    null,
  ];
}

/**
 * NpmrcEntry is one `key=value` line of an .npmrc file. Both are byte
 * strings (one character per byte), as Go reads the file.
 */
export interface NpmrcEntry {
  key: string;
  value: string;
}

/**
 * readNpmrc returns the settings of the project's own .npmrc, read from the
 * package folder and, for a nested package, from the project root too.
 * Comments and lines without `=` are skipped. Nothing is interpolated: a
 * value with `${VAR}` stays as it is.
 */
export function readNpmrc(input: Input, pkgDir: string): NpmrcEntry[] {
  const dirs = [pkgDir];
  if (resolve(pkgDir) !== resolve(input.snapshotDir)) {
    dirs.push(input.snapshotDir);
  }
  const out: NpmrcEntry[] = [];
  for (const dir of dirs) {
    let data: Uint8Array;
    try {
      data = readCapped(
        input.snapshotDir,
        relIn(input.snapshotDir, joinPath(dir, ".npmrc")),
        1 << 20,
      );
    } catch {
      continue;
    }
    for (let line of Buffer.from(data).toString("latin1").split("\n")) {
      line = trimSpaceByteString(line);
      if (line === "" || line.startsWith(";") || line.startsWith("#")) {
        continue;
      }
      const eq = line.indexOf("=");
      if (eq < 0) {
        continue;
      }
      out.push({
        key: trimSpaceByteString(line.slice(0, eq)),
        value: trimQuotes(trimSpaceByteString(line.slice(eq + 1))),
      });
    }
  }
  return out;
}

/** trimSpaceByteString is strings.TrimSpace over a byte string. */
export function trimSpaceByteString(s: string): string {
  return Buffer.from(trimSpaceBytes(Buffer.from(s, "latin1"))).toString(
    "latin1",
  );
}

/**
 * lowerHost is strings.ToLower over a byte string: ASCII byte by byte, other
 * text rune by rune (an invalid byte becomes U+FFFD, as in Go).
 */
export function lowerByteString(s: string): string {
  if (!/[\u0080-\uffff]/.test(s)) {
    return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  }
  return toByteString(toLower(shownByteString(s)));
}

/** shownBytes is a byte string as Go's JSON encoder writes it: invalid bytes become U+FFFD. */
export function shownByteString(s: string): string {
  return goString(Buffer.from(s, "latin1"));
}
