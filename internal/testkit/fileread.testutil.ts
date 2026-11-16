// A counter on the host's file reads, for tests that show no reader loaded a
// file whole.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** FileReads is what watchFileReads saw of the files whose path ends with a suffix. */
export interface FileReads {
  /** largestRead is the most bytes one call of a reader returned of one such file. */
  largestRead(): number;
  /** opens is how often each such file was opened, by its path. */
  opens(): ReadonlyMap<string, number>;
}

/**
 * watchFileReads counts, until the test ends, what one call of readFileSync
 * or readSync returns for files whose path ends with suffix. A reader that
 * loads a file whole shows as one call with the size of the file; a reader
 * that streams it, as the hash of the Snapshot does, as many small ones. A
 * reader that goes through other calls is not seen.
 */
export function watchFileReads(t: TestContext, suffix: string): FileReads {
  const paths = new Set<number>();
  let largest = 0;
  const opened = new Map<string, number>();
  const watched = (p: unknown): boolean =>
    (typeof p === "string" || Buffer.isBuffer(p)) &&
    p.toString().endsWith(suffix);

  const openSync = fs.openSync.bind(fs);
  const readFileSync = fs.readFileSync.bind(fs) as (
    ...a: unknown[]
  ) => string | Buffer;
  const readSync = fs.readSync.bind(fs) as (...a: unknown[]) => number;

  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = openSync(...args);
    // The number of a closed file may come back for another one.
    if (watched(args[0])) {
      const name = String(args[0]);
      opened.set(name, (opened.get(name) ?? 0) + 1);
      paths.add(fd);
    } else {
      paths.delete(fd);
    }
    return fd;
  });
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    const out = readFileSync(...args);
    const first = args[0];
    if (watched(first) || (typeof first === "number" && paths.has(first))) {
      largest = Math.max(largest, Buffer.byteLength(out));
    }
    return out;
  });
  t.mock.method(fs, "readSync", (...args: unknown[]) => {
    const got = readSync(...args);
    const fd = args[0];
    if (typeof fd === "number" && paths.has(fd)) {
      largest = Math.max(largest, got);
    }
    return got;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { largestRead: () => largest, opens: () => opened };
}
