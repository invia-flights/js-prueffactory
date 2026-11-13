// A `node --test` run with the tool's reporter that a test watches while it
// goes on (spec 17, ticket 05). The run starts in a process group of its own,
// so that a test file that keeps a server open is stopped with everything it
// started when the test ends, as the host stops the container.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, type TestContext } from "node:test";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { parseTestEvents, type SuiteEvents } from "./test_events.ts";

const reporterSource = readFileSync(
  new URL("js/node-test-reporter.js", import.meta.url),
);

/**
 * roots are the folders of the runs this file started: the check below looks
 * for processes that name one. A test file that keeps a server open, and the
 * `node --test` that waits for it, stay alive for good when nobody kills
 * them (found in 2026-11: processes hours and days old).
 */
const roots = new Set<string>();

/** survivors lists the processes of the machine whose command line names a root. */
function survivors(): string[] {
  const table = execFileSync("ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  });
  return table
    .split("\n")
    .filter((line) => [...roots].some((root) => line.includes(root)));
}

// The runs are stopped by their tests (see stop in startNodeTest). This
// fails the test file that left one behind, and the exit handler below ends
// the groups when the file's process stops before its tests are done.
after(async () => {
  const deadline = Date.now() + 10_000;
  let left = survivors();
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    left = survivors();
  }
  assert.deepEqual(left, [], "processes of this file's tests still run");
});

/** groups are the process groups of the runs that were not stopped yet. */
const groups = new Set<number>();
process.once("exit", () => {
  for (const g of groups) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {
      // the group is gone already
    }
  }
});

/** marker is the end marker the runs of this module ask the reporter to print. */
export const marker = "jspf-end-marker-for-this-test";

/** Options of startNodeTest. */
export interface StartOptions {
  /** args replace the files that `node --test` runs; the default is all test/*.test.js. */
  args?: readonly string[];
  /** env is added to the environment of the run. */
  env?: Record<string, string>;
  /** reporter is the source of a reporter that replaces the tool's. */
  reporter?: string;
  /**
   * settings is the text of reporter-settings.json, the file that the Run
   * writes next to the reporter (the limit reporterQuietMs); the default is
   * no file, so that the reporter has its own default.
   */
  settings?: string;
}

/** Watched is a run of `node --test` that is still going on, or ended. */
export interface Watched {
  root: string;
  child: ChildProcess;
  /** exited resolves with the exit code when the main process ends. */
  exited: Promise<number | null>;
  stderr: () => string;
  stdout: () => string;
  /**
   * exitCodeWithin resolves with the exit code of the main process, or with
   * "still running" when it did not end within the limit. Its timer does not
   * outlive the answer, so that the test file's process is not held back.
   */
  exitCodeWithin(limitMs: number): Promise<number | null | "still running">;
  /** markerSeen says whether the end marker has been printed on stderr. */
  markerSeen: () => boolean;
  /** lines are the events written so far, as they are in the file. */
  lines: () => Record<string, unknown>[];
  /** events is the real reader's view of the file as it is now. */
  events: () => SuiteEvents;
  /**
   * waitFor polls until check says true and returns the time it took in
   * milliseconds, or null when the limit passed first.
   */
  waitFor(check: () => boolean, limitMs: number): Promise<number | null>;
  /** stop ends the run and everything it started. */
  stop: () => void;
}

/**
 * startNodeTest writes the files of a project, starts `node --test` with the
 * reporter on them and returns at once. The run is stopped when the test ends.
 */
export function startNodeTest(
  t: TestContext,
  files: Record<string, string>,
  options: StartOptions = {},
): Watched {
  const root = tempDir(t);
  roots.add(root);
  roots.add(realpathSync(root));
  writeFiles(root, {
    "package.json": `{ "name": "p", "private": true }\n`,
    ...files,
  });
  const reporter = join(root, "node-test-reporter.js");
  writeFileSync(reporter, options.reporter ?? reporterSource);
  if (options.settings !== undefined) {
    writeFileSync(join(root, "reporter-settings.json"), options.settings);
  }
  const eventFile = join(root, "events.jsonl");
  const child = spawn(
    process.execPath,
    [
      "--test",
      `--test-reporter=${reporter}`,
      "--test-reporter-destination=stdout",
      ...(options.args ?? ["test/*.test.js"]),
    ],
    {
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "",
        JSPF_EVENTS: eventFile,
        JSPF_END_MARKER: marker,
        ...options.env,
      },
    },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (b: Buffer) => {
    out += b.toString("utf8");
  });
  child.stderr.on("data", (b: Buffer) => {
    err += b.toString("utf8");
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      resolve(code);
    });
  });
  if (child.pid !== undefined) groups.add(child.pid);
  const stop = (): void => {
    try {
      if (child.pid !== undefined) {
        groups.delete(child.pid);
        process.kill(-child.pid, "SIGKILL");
      }
    } catch {
      // The group is gone already.
    }
  };
  t.after(stop);
  const lines = (): Record<string, unknown>[] =>
    existsSync(eventFile)
      ? readFileSync(eventFile, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
  return {
    root: realpathSync(root),
    child,
    exited,
    stderr: () => err,
    stdout: () => out,
    async exitCodeWithin(limitMs) {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          exited,
          new Promise<"still running">((r) => {
            timer = setTimeout(() => {
              r("still running");
            }, limitMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    markerSeen: () => err.includes(marker),
    lines,
    events: () =>
      parseTestEvents(existsSync(eventFile) ? readFileSync(eventFile) : null),
    async waitFor(check, limitMs) {
      const t0 = Date.now();
      while (!check()) {
        if (Date.now() - t0 > limitMs) return null;
        await new Promise((r) => setTimeout(r, 20));
      }
      return Date.now() - t0;
    },
    stop,
  };
}
