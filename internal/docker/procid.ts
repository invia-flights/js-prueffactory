// What identifies a process beyond its number: the process start time, and on
// Linux the process namespace. A Run writes both into the labels of its
// resources; the sweep of a later Run reads them to tell a live Run from a
// process that only reuses the number.
//
// A number means something only inside one process namespace, and only for as
// long as the process lives; the start time makes a reused number show. Both
// values are plain strings that are compared for equality and never read. A
// value that cannot be read is undefined, and the Run that needs it is then
// judged by its deadline only.

import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";

// ProcessLook is what one look at a process number finds. start is undefined
// when the process exists but its start time cannot be read.
export type ProcessLook =
  | { readonly running: false }
  | { readonly running: true; readonly start: string | undefined };

// ProcessView is what the sweep knows about the processes of this machine:
// the identity of its own process namespace and a look at any process number.
export interface ProcessView {
  readonly namespace: string | undefined;
  look(pid: number): ProcessLook;
}

// processNamespace is the identity of the PID namespace of this process, for
// example "pid:[4026531836]". It is undefined where there is no such thing
// (macOS) or where /proc cannot be read.
export function processNamespace(): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return undefined;
  }
}

// processStart is the start time of a process as a string that is the same
// every time it is read for the same process: on Linux the start time in clock
// ticks since boot from /proc/<pid>/stat, elsewhere the start time in seconds
// since the epoch that `ps` prints. It is undefined when the process does not
// exist or the value cannot be read.
export function processStart(pid: number): string | undefined {
  return process.platform === "linux" ? linuxStart(pid) : psStart(pid);
}

function linuxStart(pid: number): string | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${String(pid)}/stat`, "latin1");
  } catch {
    return undefined;
  }
  // The second field, the command name, is in parentheses and may hold
  // anything; the fields after the last ")" are separated by spaces. The start
  // time is field 22 of the line, the 20th after the name.
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = rest[19];
  return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : undefined;
}

function psStart(pid: number): string | undefined {
  let out: string;
  try {
    // A fixed time zone and locale: two Runs of one machine must print the
    // same text for one process, whatever their environments say.
    out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { TZ: "UTC", LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
  } catch {
    return undefined;
  }
  const ms = Date.parse(out.trim() + " UTC");
  return Number.isNaN(ms) ? undefined : String(Math.floor(ms / 1000));
}

// processExists says whether a process with this number exists. A process of
// another user counts as existing.
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

let ownStart: { value: string | undefined } | undefined;

// ownProcessStart is processStart of this process, read once.
export function ownProcessStart(): string | undefined {
  ownStart ??= { value: processStart(process.pid) };
  return ownStart.value;
}

// realProcesses is the view of the processes of this machine.
export function realProcesses(): ProcessView {
  const seen = new Map<number, ProcessLook>();
  return {
    namespace: processNamespace(),
    look(pid) {
      let look = seen.get(pid);
      if (look === undefined) {
        look = processExists(pid)
          ? { running: true, start: processStart(pid) }
          : { running: false };
        seen.set(pid, look);
      }
      return look;
    },
  };
}
