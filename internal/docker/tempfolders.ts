// The temporary folder of a Run holds the host-side copy of the Snapshot, the
// `.env` files of the project included. A Run that dies leaves it behind, so
// every Run writes an owner file into its folder before it copies a project
// file, and the sweep of a later Run removes the folders of abandoned Runs
// under the rule of the Docker sweep (see sweep.ts).
//
// The sweep removes a folder only when it is plainly one of ours: its name is
// jspf-<run-id>-<six characters>, it is a real folder (not a link), the
// current user owns it, and it holds a readable owner file of a regular file
// that names the same Run. Anything else is left alone, however old.

import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  joinErrors,
  LabelDeadline,
  LabelHost,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
} from "./common.ts";
import { type Scope } from "./driver.ts";
import { type ProcessView, realProcesses } from "./procid.ts";
import { abandoned, type ResourceOwner } from "./sweep.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { Pace } from "../pace/pace.ts";
import { formatRFC3339 } from "../gocompat/time.ts";

// ownerFileName is the owner file inside the temporary folder of a Run.
export const ownerFileName = "jspf-owner.json";

// maxOwnerFile bounds what the sweep reads of a file that anybody who can
// write to the temporary folder could have planted.
const maxOwnerFile = 16 * 1024;

// writeOwnerFile writes the owner file of the Run of scope into its temporary
// folder: a JSON object with the fields of the Docker labels, under the keys of
// the labels. It fails when the file exists already.
export function writeOwnerFile(dir: string, scope: Scope): void {
  const fields: Record<string, string> = {
    [LabelRunID]: scope.runID,
    [LabelHost]: scope.host,
    [LabelPID]: String(scope.pid),
    [LabelDeadline]: formatRFC3339(scope.deadline),
  };
  if (scope.pidStart !== undefined) {
    fields[LabelPIDStart] = scope.pidStart;
  }
  if (scope.pidNamespace !== undefined) {
    fields[LabelPIDNamespace] = scope.pidNamespace;
  }
  writeFileSync(join(dir, ownerFileName), JSON.stringify(fields) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
}

// folderPrefix and suffixLength are the naming of mkdtemp in the Run:
// jspf-<run-id>-<six random characters>.
const folderPrefix = "jspf-";
const suffixLength = 6;

// ownerOf reads the owner file of folder. It is undefined for a folder that is
// not ours to judge: no readable regular owner file, content that is not what
// writeOwnerFile writes, or an owner file of another Run than the name says.
function ownerOf(dir: string, name: string): ResourceOwner | undefined {
  const file = join(dir, ownerFileName);
  let text: string;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > maxOwnerFile) {
      return undefined;
    }
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const field = (key: string): string | undefined => {
    const v = (parsed as Record<string, unknown>)[key];
    return typeof v === "string" ? v : undefined;
  };
  const runID = field(LabelRunID);
  const host = field(LabelHost);
  const pid = field(LabelPID);
  const deadline = field(LabelDeadline);
  if (
    runID === undefined ||
    host === undefined ||
    pid === undefined ||
    deadline === undefined ||
    !/^\d{1,10}$/.test(pid) ||
    !name.startsWith(folderPrefix + runID + "-") ||
    name.length !== folderPrefix.length + runID.length + 1 + suffixLength
  ) {
    return undefined;
  }
  return {
    host,
    pid: Number(pid),
    deadline,
    start: field(LabelPIDStart) ?? "",
    namespace: field(LabelPIDNamespace) ?? "",
  };
}

// paceMs is the work of the sweep between two turns of the event loop.
const paceMs = 10;

// SweepTempResult is the temporary folders a sweep removed and, when something
// failed, why.
export interface SweepTempResult {
  readonly removed: readonly string[];
  readonly error?: Error;
}

// sweepTempFolders removes the temporary folders in tempDir of Runs that are
// abandoned under the rule of the Docker sweep. A folder of the Run with
// ownRunID is never touched. uid is the user whose folders may be removed; the
// current user by default, and nothing is removed where there is no such thing.
export async function sweepTempFolders(
  tempDir: string,
  signal: AbortSignal,
  now: Date,
  host: string,
  ownRunID: string,
  processes: ProcessView = realProcesses(),
  uid: number | null = process.getuid?.() ?? null,
): Promise<SweepTempResult> {
  if (uid === null) {
    return { removed: [] };
  }
  let names: string[];
  try {
    names = await readdir(tempDir);
  } catch (err) {
    return {
      removed: [],
      error: new Error(
        `cannot list the temporary folder ${tempDir}: ${errorMessage(err)}`,
        { cause: err },
      ),
    };
  }
  const removed: string[] = [];
  const errs: Error[] = [];
  // Looking at a folder is synchronous work (a file read, a look at the
  // process table), so the loop gives the event loop a turn now and then: the
  // time limit of the sweep and an interrupt get through.
  const pace = new Pace(signal, paceMs, () => new Error("sweep ended"));
  for (const name of names) {
    try {
      await pace.next();
    } catch {
      break;
    }
    if (
      !name.startsWith(folderPrefix) ||
      name.length < folderPrefix.length + 1 + suffixLength ||
      name.includes("\0")
    ) {
      continue;
    }
    const dir = join(tempDir, name);
    try {
      // lstat: a link with the tool's naming is not a folder of ours.
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.uid !== uid) {
        continue;
      }
      const owner = ownerOf(dir, name);
      if (
        owner === undefined ||
        name.slice(0, -suffixLength) === folderPrefix + ownRunID + "-"
      ) {
        continue;
      }
      if (!abandoned(owner, now, host, processes)) {
        continue;
      }
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      errs.push(
        new Error(
          `removing leftover temporary folder ${dir}: ${errorMessage(err)}`,
          { cause: err },
        ),
      );
      continue;
    }
    removed.push(dir);
  }
  const error = joinErrors(errs);
  return error === undefined ? { removed } : { removed, error };
}
