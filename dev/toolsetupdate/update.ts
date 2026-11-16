// update refreshes the pinned toolset table in the TypeScript sources of a
// folder (see main.ts for the command).
import {
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import ts from "typescript";

import { compareBytes } from "../../internal/gocompat/strings.ts";
import { errorMessage } from "../../internal/gocompat/errors.ts";

/** Sources answers what the registries and release servers say today. */
export interface Sources {
  /**
   * imageDigest returns the multi-arch index digest of repo:tag, or rejects
   * when the image must not be pinned (for example no arm64 entry).
   */
  imageDigest(signal: AbortSignal, repo: string, tag: string): Promise<string>;
  /** checksum returns the SHA-256 the release server publishes for an archive. */
  checksum(signal: AbortSignal, archiveURL: string): Promise<string>;
  /**
   * fileChecksum returns the SHA-256 of the content of the file at fileURL,
   * for files that no server publishes a checksum for.
   */
  fileChecksum(signal: AbortSignal, fileURL: string): Promise<string>;
}

/** FileOps is what update does to files; tests pass one that fails on demand. */
export interface FileOps {
  writeFile(path: string, data: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
}

/** nodeFiles are the file operations of the machine. */
export const nodeFiles: FileOps = {
  writeFile: (path, data) => {
    writeFileSync(path, data);
  },
  rename: (from, to) => {
    renameSync(from, to);
  },
  remove: (path) => {
    rmSync(path, { force: true });
  },
};

/** NoToolsetError says the folder is not one that holds a toolset table. */
export class NoToolsetError extends Error {}

/**
 * WriteError says a step of writing the files failed. `replaced` are the
 * files that already hold their new content, `notReplaced` the files that
 * still hold the old one, `leftover` the temporary files that could not be
 * removed afterwards. With nothing replaced, nothing changed on disk.
 */
export class WriteError extends Error {
  readonly step: string;
  readonly replaced: readonly string[];
  readonly notReplaced: readonly string[];
  readonly leftover: readonly string[];

  constructor(
    step: string,
    cause: unknown,
    replaced: readonly string[],
    notReplaced: readonly string[],
    leftover: readonly string[],
  ) {
    super(`${step} failed: ${errorMessage(cause)}`, { cause });
    this.step = step;
    this.replaced = replaced;
    this.notReplaced = notReplaced;
    this.leftover = leftover;
  }

  /** report is the text the command prints. */
  report(): string {
    const list = (title: string, names: readonly string[]): string =>
      `${title}\n${names.map((f) => `  ${f}\n`).join("")}`;
    let out =
      this.replaced.length === 0
        ? `toolsetupdate: nothing changed: ${this.message}\n`
        : `toolsetupdate: THE TABLE IS PARTLY REWRITTEN: ${this.message}\n` +
          list("already replaced:", this.replaced) +
          list("not replaced:", this.notReplaced) +
          "restore the replaced files (git checkout) or run the command again\n";
    if (this.leftover.length > 0) {
      out += list("temporary files that could not be removed:", this.leftover);
    }
    return out;
  }
}

/** Change is one pinned value that differs from what the sources say. */
export interface Change {
  readonly file: string;
  readonly what: string; // "node:24.22.1" or the archive URL
  readonly old: string;
  readonly new: string;
}

/** changeString is the line the command prints for a change. */
export function changeString(c: Change): string {
  return `${c.file}: ${c.what}: ${c.old} -> ${c.new}`;
}

// pin is one value of the table to refresh: the literal holding it and how
// to look the current value up.
interface Pin {
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly what: string;
  readonly old: string;
  readonly lookup: (signal: AbortSignal, src: Sources) => Promise<string>;
}

interface Parsed {
  readonly path: string;
  readonly src: string;
  readonly pins: Pin[];
}

// isTableFile says whether a file of the folder belongs to the table: the
// TypeScript sources, not the tests and their helpers.
function isTableFile(name: string): boolean {
  return (
    name.endsWith(".ts") &&
    !name.endsWith(".d.ts") &&
    !name.endsWith(".test.ts") &&
    !name.endsWith(".testutil.ts")
  );
}

function syntaxErrors(path: string, src: string): string[] {
  const out = ts.transpileModule(src, {
    fileName: path,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2024 },
  });
  return (out.diagnostics ?? []).map(
    (d) => `${path}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`,
  );
}

/**
 * update refreshes the pinned table in the TypeScript sources of dir. The
 * table is found by shape, not by name, so a tool added later is refreshed
 * without a change here: any object literal with string repo, tag and digest
 * properties is an image, any with string url and sha256 properties is a
 * release archive with its checksum, and any with string raw and sha256
 * properties is a plain file whose checksum is the hash of its content. Tags
 * and versions stay as they are; only digests and checksums move. When any
 * value cannot be resolved, or an image is refused, nothing is written and
 * the error lists every problem, one per line. With write false the files
 * stay untouched and the changes are only returned.
 */
export async function update(
  signal: AbortSignal,
  dir: string,
  src: Sources,
  write: boolean,
  files: FileOps = nodeFiles,
): Promise<Change[]> {
  let isDir: boolean;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    throw new NoToolsetError(`${dir}: the folder does not exist`);
  }
  if (!isDir) {
    throw new NoToolsetError(`${dir}: not a folder`);
  }
  const names = readdirSync(dir).filter(isTableFile);
  names.sort(compareBytes);
  const all: Parsed[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const content = readFileSync(path, "utf8");
    const errors = syntaxErrors(path, content);
    if (errors.length > 0) {
      throw new Error(errors.join("\n"));
    }
    all.push({ path, src: content, pins: findPins(path, content, name) });
  }

  if (all.every((p) => p.pins.length === 0)) {
    throw new NoToolsetError(
      `${dir}: the folder holds no toolset (no pinned image digest or checksum found)`,
    );
  }

  const changes: Change[] = [];
  const problems: unknown[] = [];
  const edits = new Map<
    string,
    { start: number; end: number; new: string }[]
  >();
  const cache = new Map<string, string>();
  for (const p of all) {
    for (const pn of p.pins) {
      let cur = cache.get(pn.what);
      if (cur === undefined) {
        try {
          cur = await pn.lookup(signal, src);
        } catch (err) {
          problems.push(err);
          continue;
        }
        cache.set(pn.what, cur);
      }
      if (cur === pn.old) {
        continue;
      }
      changes.push({ file: pn.file, what: pn.what, old: pn.old, new: cur });
      const es = edits.get(p.path) ?? [];
      es.push({ start: pn.start, end: pn.end, new: cur });
      edits.set(p.path, es);
    }
  }
  if (problems.length > 0) {
    throw new Error(problems.map((e) => errorMessage(e)).join("\n"));
  }
  if (!write) {
    return changes;
  }
  const rewritten = new Map<string, string>();
  for (const p of all) {
    const es = edits.get(p.path);
    if (es === undefined) {
      continue;
    }
    let out = p.src;
    for (const e of [...es].sort((a, b) => b.start - a.start)) {
      out = out.slice(0, e.start) + JSON.stringify(e.new) + out.slice(e.end);
    }
    const errors = syntaxErrors(p.path, out);
    if (errors.length > 0) {
      throw new Error(
        `the rewritten ${p.path} no longer parses: ${errors.join("\n")}`,
      );
    }
    rewritten.set(p.path, out);
  }
  replaceAll(rewritten, files);
  return changes;
}

// tempName is where a file is written before it replaces the original. The
// suffix keeps it out of isTableFile.
function tempName(path: string): string {
  return `${path}.toolsetupdate.tmp`;
}

// replaceAll writes every file under a temporary name first and renames them
// at the end, so that a failing step leaves the files as they were. A rename
// that fails after others succeeded cannot be undone; the error names the
// files on each side.
function replaceAll(
  rewritten: ReadonlyMap<string, string>,
  files: FileOps,
): void {
  const paths = [...rewritten.keys()];
  const removeTemps = (names: readonly string[]): string[] => {
    const leftover: string[] = [];
    for (const path of names) {
      try {
        files.remove(tempName(path));
      } catch {
        leftover.push(tempName(path));
      }
    }
    return leftover;
  };
  for (const [i, path] of paths.entries()) {
    try {
      files.writeFile(tempName(path), rewritten.get(path) ?? "");
    } catch (err) {
      // The temporary file of the failing write may exist in part.
      const leftover = removeTemps(paths.slice(0, i + 1));
      throw new WriteError(
        `writing ${tempName(path)}`,
        err,
        [],
        paths,
        leftover,
      );
    }
  }
  for (const [i, path] of paths.entries()) {
    try {
      files.rename(tempName(path), path);
    } catch (err) {
      const leftover = removeTemps(paths.slice(i));
      throw new WriteError(
        `renaming ${tempName(path)} to ${path}`,
        err,
        paths.slice(0, i),
        paths.slice(i),
        leftover,
      );
    }
  }
}

type StringLiteral = ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;

// stringFields returns the properties of an object literal whose value is a
// plain string literal, by name.
function stringFields(
  lit: ts.ObjectLiteralExpression,
): Map<string, StringLiteral> {
  const out = new Map<string, StringLiteral>();
  for (const p of lit.properties) {
    if (!ts.isPropertyAssignment(p)) {
      continue;
    }
    if (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)) {
      continue;
    }
    const v = p.initializer;
    if (ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)) {
      out.set(p.name.text, v);
    }
  }
  return out;
}

// findPins lists the digest and checksum literals of one file, in source
// order.
function findPins(path: string, content: string, file: string): Pin[] {
  const sf = ts.createSourceFile(path, content, ts.ScriptTarget.ES2024, true);
  const pins: Pin[] = [];
  const pin = (
    lit: StringLiteral,
    what: string,
    lookup: Pin["lookup"],
  ): void => {
    pins.push({
      file,
      start: lit.getStart(sf),
      end: lit.getEnd(),
      what,
      old: lit.text,
      lookup,
    });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isObjectLiteralExpression(n)) {
      const f = stringFields(n);
      const repo = f.get("repo");
      const tag = f.get("tag");
      const digest = f.get("digest");
      if (repo && tag && digest) {
        const r = repo.text;
        const t = tag.text;
        pin(digest, `${r}:${t}`, (signal, src) =>
          src.imageDigest(signal, r, t),
        );
      }
      const sum = f.get("sha256");
      const url = f.get("url");
      if (url && sum) {
        const u = url.text;
        pin(sum, u, (signal, src) => src.checksum(signal, u));
      }
      const raw = f.get("raw");
      if (raw && sum) {
        const u = raw.text;
        pin(sum, u, (signal, src) => src.fileChecksum(signal, u));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return pins;
}
