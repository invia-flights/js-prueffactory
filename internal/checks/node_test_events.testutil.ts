// The events of a real `node --test` run, as js/node-test-reporter.js writes
// them, for a Seam A test whose stand-in docker plays the container (spec 17,
// ticket 11). The project's test files run on the Node that runs the test, in
// a folder of their own, and the folder's name is replaced by the container's
// /work, where a Run sees the Working copy.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";

const reporterSource = readFileSync(
  new URL("js/node-test-reporter.js", import.meta.url),
);

/** RealEvents is the project of a real run and the events it wrote. */
export interface RealEvents {
  /** root is the folder of the project, where its tests ran. */
  root: string;
  /** events is the event file's text, with every path in /work. */
  events: string;
}

/** realNodeTestEvents is the events of realNodeEvents. */
export function realNodeTestEvents(
  t: Parameters<typeof tempDir>[0],
  files: Readonly<Record<string, string>>,
): string {
  return realNodeEvents(t, files).events;
}

/**
 * realNodeEvents runs `node --test` with the reporter on the test files of
 * a new project (path -> content), which stays for the test to run more.
 */
export function realNodeEvents(
  t: Parameters<typeof tempDir>[0],
  files: Readonly<Record<string, string>>,
): RealEvents {
  const root = tempDir(t);
  writeFiles(root, { "package.json": `{ "name": "p", "private": true }\n` });
  writeFiles(root, files);
  const reporter = join(root, "node-test-reporter.js");
  writeFileSync(reporter, reporterSource);
  const eventFile = join(root, "events.jsonl");
  spawnSync(
    process.execPath,
    [
      "--test",
      `--test-reporter=${reporter}`,
      "--test-reporter-destination=stdout",
      ...Object.keys(files),
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        JSPF_EVENTS: eventFile,
        JSPF_END_MARKER: "jspf-end-marker",
      },
      encoding: "utf8",
    },
  );
  const events = readFileSync(eventFile, "utf8").replaceAll(
    realpathSync(root),
    "/work",
  );
  return { root, events };
}
