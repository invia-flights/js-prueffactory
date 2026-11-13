// The writer validates a finished result set and writes report.json,
// report.schema.json and report.md into the report folder, each file
// atomically. A set that fails validation is never written as a Report: it is
// kept as report.invalid.json for debugging.
//
// A Report is whole or absent. The files are written in this order, and it is
// stated here and nowhere else:
//   1. the artifacts,
//   2. report.schema.json (with JSON),
//   3. every chosen format except the completion file (report.md with JSON);
//      a format added later, such as the summary.md of spec 4, goes here,
//   4. the completion file: report.json, or report.md when JSON is not chosen.
// A reader that finds the completion file finds a complete Report. When a
// write fails, every file and folder this call created is removed again and
// the error lists them.

import {
  closeSync,
  existsSync,
  fchmodSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import {
  createTemp,
  errnoText,
  GoError,
  mkdirAll,
  pathError,
} from "../gocompat/os.ts";
import { json } from "../render/json.ts";
import { markdown } from "../render/markdown.ts";
import { normalize } from "../resultset/normalize.ts";
import type { Set } from "../resultset/types.ts";
import { validate as validateRules } from "../resultset/validate.ts";
import {
  FileName,
  report,
  validate as validateSchema,
} from "../schema/schema.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { appendAll } from "../gocompat/append.ts";

/** File names in the report folder. */
export const JSONFile = "report.json";
export const MarkdownFile = "report.md";
export const InvalidFile = "report.invalid.json";

/** Formats says which reports to write. */
export interface Formats {
  readonly json: boolean;
  readonly markdown: boolean;
}

/** maxShownProblems is how many problems the message shows. */
const maxShownProblems = 20;

/**
 * InvalidReportError is thrown when the result set fails the schema or the
 * consistency rules. The set was kept as report.invalid.json at path, or not
 * kept (path is empty) when it does not encode.
 */
export class InvalidReportError extends Error {
  /** problems holds every problem found, one per violation. */
  readonly problems: string[];
  readonly path: string;
  /**
   * notes are lines from the producer that help to find the cause, such as
   * which redaction rule rewrote the failing fields.
   */
  readonly notes: string[] = [];

  constructor(problems: string[], path: string) {
    super("");
    this.name = "InvalidReportError";
    this.problems = problems;
    this.path = path;
    this.message = this.text();
  }

  /** addNotes appends lines to the message. */
  addNotes(...lines: string[]): void {
    appendAll(this.notes, lines);
    this.message = this.text();
  }

  // text is Go's Error(): the first problems, how many more there are, where
  // the whole Report is kept, and the notes.
  private text(): string {
    let shown = this.problems;
    let more = "";
    if (shown.length > maxShownProblems) {
      more = `\n  ... and ${String(shown.length - maxShownProblems)} more problems`;
      shown = shown.slice(0, maxShownProblems);
    }
    const kept = this.path === "" ? "" : ` (kept as ${this.path})`;
    let msg = `the Report failed its own validation${kept}:\n  ${shown.join("\n  ")}${more}`;
    if (this.notes.length > 0) {
      msg += "\n" + this.notes.join("\n");
    }
    return msg;
  }
}

/**
 * Created is what one call of write made in the file system: the files in the
 * order they were finished and the folders in the order they were made. A file
 * that existed before the call is not recorded.
 */
class Created {
  readonly #files: string[] = [];
  readonly #folders: string[] = [];

  /** folder makes dir and its missing parents and records the ones it made. */
  folder(dir: string): void {
    const missing: string[] = [];
    for (let p = dir; p !== dirname(p) && !existsSync(p); p = dirname(p)) {
      missing.push(p);
    }
    try {
      mkdirAll(dir, 0o755);
    } finally {
      // What was made is recorded even when a later folder failed.
      for (const p of missing.reverse()) {
        if (existsSync(p)) {
          this.#folders.push(p);
        }
      }
    }
  }

  /** file writes data atomically and records the file. */
  file(path: string, data: Uint8Array): void {
    const existed = existsSync(path);
    writeAtomic(path, data);
    if (!existed) {
      this.#files.push(path);
    }
  }

  /**
   * undo removes the files, last first, then the folders, deepest first. A
   * folder that holds something else stays. It returns what is gone, in the
   * order it was made and relative to dir, and what could not be removed.
   */
  undo(dir: string): { removed: string[]; stuck: string[] } {
    const removed: string[] = [];
    const stuck: string[] = [];
    const shown = (p: string, folder: boolean): string => {
      const rel = relative(dir, p);
      if (rel === "") {
        return dir + "/";
      }
      return folder ? rel + "/" : rel;
    };
    for (const p of [...this.#files].reverse()) {
      try {
        unlinkSync(p);
        removed.push(shown(p, false));
      } catch {
        stuck.push(shown(p, false));
      }
    }
    removed.reverse();
    for (const p of [...this.#folders].reverse()) {
      try {
        rmdirSync(p);
        removed.push(shown(p, true));
      } catch {
        // It holds something that is not ours: it stays.
      }
    }
    return { removed, stuck };
  }
}

/**
 * write validates s and writes the selected files into dir, creating it. It
 * throws an InvalidReportError when the set is not a valid Report, and a
 * GoError with Go's text when a file cannot be written; then no file or
 * folder this call created is left, and the message lists them.
 *
 * Every string leaves the process through here, so the set must already be
 * redacted: the engine runs the Redactor before finalize and write.
 */
export function write(dir: string, s: Set, f: Formats): void {
  normalize(s);
  // The rules run before the encoder: a value that cannot be encoded, such as
  // a NaN Metric, is named by its rule and not by the encoder's message.
  const rules = validateRules(s);
  let doc: Uint8Array | null = null;
  let encodeError = "";
  try {
    doc = json(s);
  } catch (err) {
    if (rules.length === 0) {
      throw new GoError(`cannot render report.json: ${errorMessage(err)}`);
    }
    encodeError = errorMessage(err);
  }
  const problems = [...(doc === null ? [] : validateSchema(doc)), ...rules];

  const made = new Created();
  try {
    made.folder(dir);
  } catch (err) {
    made.undo(dir);
    throw new GoError(`cannot create the report folder: ${errorMessage(err)}`);
  }
  if (problems.length > 0 || doc === null) {
    if (doc === null) {
      // Nothing to keep: the set does not encode, and the folder stays as it was.
      made.undo(dir);
      problems.push(`the invalid report cannot be encoded: ${encodeError}`);
      throw new InvalidReportError(problems, "");
    }
    const path = join(dir, InvalidFile);
    try {
      writeAtomic(path, doc);
    } catch (err) {
      problems.push(
        "also failed to keep the invalid report: " + errorMessage(err),
      );
    }
    throw new InvalidReportError(problems, path);
  }
  try {
    writeFiles(dir, s, f, doc, made);
  } catch (err) {
    const { removed, stuck } = made.undo(dir);
    let msg = errorMessage(err);
    if (removed.length > 0) {
      msg += "\nremoved:\n  " + removed.join("\n  ");
    }
    if (stuck.length > 0) {
      msg += "\ncould not remove:\n  " + stuck.join("\n  ");
    }
    throw new GoError(msg);
  }
}

// writeFiles writes the files of a valid Report in the order stated at the top
// of this file.
function writeFiles(
  dir: string,
  s: Set,
  f: Formats,
  doc: Uint8Array,
  made: Created,
): void {
  for (const a of s.artifacts) {
    if (a.content === null) {
      continue; // the producer saved this one itself
    }
    // eslint-disable-next-line no-restricted-syntax -- the segments of one artifact path
    const target = join(dir, ...a.path.split("/"));
    try {
      made.folder(dirname(target));
    } catch (err) {
      throw new GoError(
        `cannot create the folder for artifact ${a.path}: ${errorMessage(err)}`,
      );
    }
    made.file(target, a.content);
  }
  if (f.json) {
    made.file(join(dir, FileName), report());
  }
  if (f.markdown && f.json) {
    made.file(join(dir, MarkdownFile), markdown(s));
  }
  // The completion file is the last one.
  if (f.json) {
    made.file(join(dir, JSONFile), doc);
  } else if (f.markdown) {
    made.file(join(dir, MarkdownFile), markdown(s));
  }
}

// writeAtomic writes to a temporary name in the same folder and renames.
function writeAtomic(path: string, data: Uint8Array): void {
  const name = basename(path);
  let fd: number;
  let tmp: string;
  try {
    [fd, tmp] = createTemp(dirname(path), "." + name + ".tmp-");
  } catch (err) {
    throw new GoError(`cannot write ${name}: ${errorMessage(err)}`);
  }
  let renamed = false;
  try {
    try {
      for (let off = 0; off < data.length;) {
        off += writeSync(fd, data, off, data.length - off);
      }
    } catch (err) {
      throw new GoError(
        `cannot write ${name}: ${pathError("write", tmp, err).message}`,
      );
    }
    try {
      fchmodSync(fd, 0o644);
    } catch (err) {
      throw pathError("chmod", tmp, err);
    }
    try {
      closeSync(fd);
      fd = -1;
    } catch (err) {
      fd = -1;
      throw pathError("close", tmp, err);
    }
    try {
      renameSync(tmp, path);
      renamed = true;
    } catch (err) {
      throw new GoError(
        `cannot write ${name}: rename ${tmp} ${path}: ${errnoText(err)}`,
      );
    }
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // already failing
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // nothing to remove
      }
    }
  }
}
