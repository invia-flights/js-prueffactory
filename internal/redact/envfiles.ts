// The env files of a Snapshot: which files the tool reads for secret-looking
// values (spec 21, finding S8) and how many of them it reads.

import { readdirSync } from "node:fs";
import { join } from "node:path";

import { readGuarded } from "../checks/readcap.ts";
import { parseDotEnv } from "../discovery/compose_env.ts";
import { compareBytes } from "../gocompat/strings.ts";

/** MaxEnvFiles is how many env files the tool reads. */
export const MaxEnvFiles = 200;

/** MaxEnvFileBytes is the size above which an env file is not read. */
export const MaxEnvFileBytes = 1024 * 1024;

/** isEnvFileName says whether a file name is that of an env file: `.env`, `.env.<anything>` or `<anything>.env`. */
export function isEnvFileName(name: string): boolean {
  return name.endsWith(".env") || name.startsWith(".env.");
}

/** EnvFile is an env file that was read, with its path relative to the Snapshot and its variables. */
export interface EnvFile {
  path: string;
  env: Map<string, string>;
}

/** EnvFiles is what snapshotEnvFiles found: the files it read and how many it did not. */
export interface EnvFiles {
  files: EnvFile[];
  /** notRead counts the env files that are over the size cap, beyond the file cap or unreadable. */
  notRead: number;
}

/** Paces is what snapshotEnvFiles needs of a loop's pace: a turn of the event loop every so often. */
export interface Paces {
  next(): Promise<void>;
}

/**
 * snapshotEnvFiles reads the env files in the host-side copy of the Snapshot,
 * at any depth outside node_modules and .git: the first MaxEnvFiles in
 * order of their path that are at most MaxEnvFileBytes. A link is never
 * followed. The walk keeps its own stack, so a deep tree cannot overflow
 * the call stack, and it waits for pace between two entries.
 */
export async function snapshotEnvFiles(
  dir: string,
  pace: Paces,
): Promise<EnvFiles> {
  const out: EnvFiles = { files: [], notRead: 0 };
  const stack: { path: string; rel: string }[] = [{ path: dir, rel: "" }];
  for (;;) {
    const top = stack.pop();
    if (top === undefined) {
      return out;
    }
    let entries;
    try {
      entries = readdirSync(top.path, { withFileTypes: true });
    } catch {
      continue; // an unreadable corner must not stop the walk
    }
    entries.sort((a, b) => compareBytes(a.name, b.name));
    const dirs: { path: string; rel: string }[] = [];
    for (const e of entries) {
      await pace.next();
      const path = join(top.path, e.name);
      const rel = top.rel === "" ? e.name : `${top.rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".git") {
          dirs.push({ path, rel });
        }
      } else if (e.isFile() && isEnvFileName(e.name)) {
        readEnvFile(out, dir, rel);
      }
    }
    // The first sub folder in order is the next to be walked.
    for (let i = dirs.length - 1; i >= 0; i--) {
      const d = dirs[i];
      if (d !== undefined) {
        stack.push(d);
      }
    }
  }
}

// readEnvFile adds one env file (rel, below dir) to out, or counts it as not
// read. The read goes through the guarded reader.
function readEnvFile(out: EnvFiles, dir: string, rel: string): void {
  if (out.files.length >= MaxEnvFiles) {
    out.notRead++;
    return;
  }
  const read = readGuarded(dir, rel, {
    limit: MaxEnvFileBytes,
    over: "refuse",
  });
  if (read.kind !== "ok") {
    out.notRead++;
    return;
  }
  out.files.push({ path: rel, env: parseDotEnv(read.data) });
}
