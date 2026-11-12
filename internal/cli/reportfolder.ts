// The report folder is created and claimed when a Run starts: the folder
// exists with its parents, and a marker file that only one Run can create
// says whose it is. A folder that cannot be created is a usage error in the
// first second, not after the last Check, and two Runs with one new folder
// cannot both write a Report into it.
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { errorMessage } from "../gocompat/errors.ts";
import { quote } from "../gocompat/fmt.ts";
import { errnoCode, mkdirAll, pathError } from "../gocompat/os.ts";
import { usageError } from "./usage.ts";

/**
 * markerName is the file a Run creates in its report folder for as long as it
 * works there. Its name starts with a dot, and the README lists it.
 */
export const markerName = ".js-prueffactory-run";

/** Holder is who a marker says owns the folder. */
export interface Holder {
  runID: string;
  host: string;
  pid: number;
  start: Date;
}

/** markerText is the content of the marker of a Run. */
export function markerText(h: Holder): string {
  return [
    `run_id: ${h.runID}`,
    `host: ${h.host}`,
    `pid: ${String(h.pid)}`,
    `started_at: ${h.start.toISOString().replace(/\.\d{3}Z$/, "Z")}`,
    "",
  ].join("\n");
}

/**
 * holderAlive says whether a marker names a process of this machine that
 * still runs. A marker of another host, or one that cannot be read, is not
 * judged: only a process this Run can see counts.
 */
function holderAlive(content: string): boolean {
  const host = /^host: (.*)$/m.exec(content)?.[1];
  const pid = Number(/^pid: (\d+)$/m.exec(content)?.[1]);
  if (host !== hostname() || !Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) === "EPERM";
  }
}

/** markerReadBytes is how much of a marker is read: its own text is under 200 bytes. */
const markerReadBytes = 4096;

/**
 * readMarker reads the first 4 KiB of the marker. Another process may have
 * written any file under that name; what is longer is cut and says so.
 */
function readMarker(folder: string): string {
  try {
    const fd = openSync(join(folder, markerName), "r");
    try {
      const buf = Buffer.alloc(markerReadBytes + 1);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const text = buf
        .subarray(0, Math.min(n, markerReadBytes))
        .toString("utf8");
      return n > markerReadBytes
        ? text + "\n(the marker is longer than 4 KiB; the rest is not shown)\n"
        : text;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return `(the marker cannot be read: ${errorMessage(err)})\n`;
  }
}

function indented(content: string): string {
  return content
    .trimEnd()
    .split("\n")
    .map((l) => "  " + l)
    .join("\n");
}

function anotherRun(folder: string, content: string): Error {
  return usageError(
    `another Run is writing into this folder, or one died there: ${quote(folder)}\n` +
      `the marker ${markerName} in it says:\n${indented(content)}`,
  );
}

/**
 * markerOnlyError is the usage error for an --output-dir that holds nothing
 * but a marker. When the marker names a Run of this machine that still runs,
 * it is that Run's folder; otherwise the folder belongs to a Run that did not
 * finish. shown is the folder as the user wrote it.
 */
export function markerOnlyError(folder: string, shown: string): Error {
  const content = readMarker(folder);
  if (holderAlive(content)) {
    return anotherRun(shown, content);
  }
  const host = /^host: (.*)$/m.exec(content)?.[1];
  const elsewhere =
    host !== undefined && host !== hostname()
      ? `\nthe marker names the host ${host}, which is not this machine: make sure that its Run has ended before you delete the folder`
      : "";
  return usageError(
    `--output-dir ${quote(shown)} belongs to a Run that did not finish and can be deleted; it holds only the marker ${markerName}:\n` +
      indented(content) +
      elsewhere,
  );
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * missingParents lists the parents of dir that do not exist yet, the nearest
 * first: the folders the Run makes on its way to dir.
 */
function missingParents(dir: string): string[] {
  const missing: string[] = [];
  for (
    let p = dirname(dir);
    p !== dirname(p) && !isDirectory(p);
    p = dirname(p)
  ) {
    missing.push(p);
  }
  return missing;
}

/**
 * removeFolders removes dir and then the parents the Run made, as far as they
 * are empty: a folder with something else in it, such as report.invalid.json
 * or the Report of another Run, stays and ends the removal.
 */
function removeFolders(dir: string, parents: readonly string[]): void {
  for (const folder of [dir, ...parents]) {
    try {
      rmdirSync(folder);
    } catch {
      return;
    }
  }
}

/**
 * ReportFolderClaim is a Run's hold on its report folder. complete() ends it
 * after the last file of the Report is written; release() ends it on every
 * other path and removes the folder too when the Run created it.
 */
export class ReportFolderClaim {
  readonly #dir: string;
  readonly #created: boolean;
  readonly #madeParents: readonly string[];
  #ended = false;

  private constructor(
    dir: string,
    created: boolean,
    madeParents: readonly string[],
  ) {
    this.#dir = dir;
    this.#created = created;
    this.#madeParents = madeParents;
  }

  /**
   * claim creates the folder with its parents, then the marker with exclusive
   * creation. A failure is a usage error, and it leaves nothing behind that
   * another Run owns.
   */
  static claim(dir: string, holder: Holder): ReportFolderClaim {
    let created = false;
    const missing = missingParents(dir);
    try {
      mkdirAll(dirname(dir), 0o755);
      try {
        mkdirSync(dir, 0o755);
        created = true;
      } catch (err) {
        if (errnoCode(err) !== "EEXIST" || !isDirectory(dir)) {
          throw pathError("mkdir", dir, err);
        }
      }
    } catch (err) {
      throw usageError(
        `cannot create the report folder ${quote(dir)}: ${errorMessage(err)}`,
      );
    }
    try {
      writeFileSync(join(dir, markerName), markerText(holder), {
        flag: "wx",
        mode: 0o644,
      });
    } catch (err) {
      if (errnoCode(err) === "EEXIST") {
        // The marker is another Run's: its folder stays as it is.
        throw anotherRun(dir, readMarker(dir));
      }
      if (created) {
        removeFolders(dir, missing);
      }
      throw usageError(
        `cannot write the marker into the report folder ${quote(dir)}: ${errorMessage(pathError("open", join(dir, markerName), err))}`,
      );
    }
    return new ReportFolderClaim(dir, created, missing);
  }

  /** complete removes the marker after the last file of the Report. */
  complete(warn: (message: string) => void): void {
    if (this.#ended) {
      return;
    }
    this.#ended = true;
    this.#removeMarker(warn);
  }

  /**
   * release ends the claim of a Run that wrote no Report. It removes the
   * marker, and the folder when this Run created it and nothing else is in it.
   */
  release(warn: (message: string) => void): void {
    if (this.#ended) {
      return;
    }
    this.#ended = true;
    this.#removeMarker(warn);
    if (this.#created) {
      removeFolders(this.#dir, this.#madeParents);
    }
  }

  #removeMarker(warn: (message: string) => void): void {
    try {
      unlinkSync(join(this.#dir, markerName));
    } catch (err) {
      if (errnoCode(err) !== "ENOENT") {
        warn(
          `warning: could not remove the marker ${join(this.#dir, markerName)}: ${errorMessage(err)}`,
        );
      }
    }
  }
}
