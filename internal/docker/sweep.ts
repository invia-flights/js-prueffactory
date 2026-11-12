import {
  joinErrors,
  LabelDeadline,
  LabelHost,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
  trimSpace,
} from "./common.ts";
import type { Driver } from "./driver.ts";
import { type ProcessView, realProcesses } from "./procid.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { atoiOrZero } from "../gocompat/strconv.ts";

// sweepLeftovers removes the containers, networks and volumes that dead Runs
// left behind. A resource is abandoned when its Run's process is known to be
// dead, or when its deadline has passed and the process is not known to be
// alive. A live process that the sweep can judge protects its resources past
// the deadline: a laptop that slept during a Run must not lose that Run's
// containers to the next Run. The sweep can judge a process only when the
// labels say it ran on this host in this process namespace and name its start
// time (see judge). Resources of a Run of an older build, without the start
// time, are judged by their deadline only. Cache volumes (they carry no run
// label) and anything that is not ours are never touched, and neither is a
// resource of the Run this Driver belongs to.
//
// processes may be left out; the processes of this machine are used then. It
// returns what was removed and, after trying everything, an error naming what
// failed.
export async function sweepLeftovers(
  d: Driver,
  signal: AbortSignal,
  now: Date,
  host: string,
  processes: ProcessView = realProcesses(),
): Promise<SweepResult> {
  const label = (key: string): string => `{{.Label "${key}"}}`;
  const fieldList = [
    label(LabelRunID),
    label(LabelHost),
    label(LabelPID),
    label(LabelDeadline),
    label(LabelPIDStart),
    label(LabelPIDNamespace),
  ].join("|");
  // Containers go first, because a container can hold on to a volume.
  const kinds: { name: string; list: string[]; rm: string[] }[] = [
    {
      name: "container",
      list: [
        "ps",
        "--all",
        "--filter",
        "label=" + LabelRunID,
        "--format",
        "{{.ID}}|" + fieldList,
      ],
      rm: ["rm", "--force", "--volumes"],
    },
    {
      name: "network",
      list: [
        "network",
        "ls",
        "--filter",
        "label=" + LabelRunID,
        "--format",
        "{{.ID}}|" + fieldList,
      ],
      rm: ["network", "rm"],
    },
    {
      name: "volume",
      list: [
        "volume",
        "ls",
        "--filter",
        "label=" + LabelRunID,
        "--format",
        "{{.Name}}|" + fieldList,
      ],
      rm: ["volume", "rm", "--force"],
    },
  ];
  const removed: string[] = [];
  const errs: Error[] = [];
  for (const k of kinds) {
    let out: Buffer;
    try {
      out = await d.output(signal, k.list);
    } catch (err) {
      errs.push(err as Error);
      continue;
    }
    const doomed: string[] = [];
    for (const line of out.toString().split("\n")) {
      const parts = trimSpace(line).split("|");
      const [id, runID, ownerHost, pid, deadline, start, namespace] = parts;
      if (
        parts.length !== 7 ||
        id === undefined ||
        id === "" ||
        runID === undefined ||
        ownerHost === undefined ||
        pid === undefined ||
        deadline === undefined ||
        start === undefined ||
        namespace === undefined
      ) {
        continue;
      }
      if (runID === d.scope.runID) {
        continue;
      }
      if (
        abandoned(
          {
            host: ownerHost,
            pid: atoiOrZero(pid),
            deadline,
            start,
            namespace,
          },
          now,
          host,
          processes,
        )
      ) {
        doomed.push(id);
      }
    }
    // One by one: a concurrent Run's sweep may already have removed some of
    // them, and a single failing id must not hide what the rest did.
    for (const id of doomed) {
      try {
        await d.output(signal, [...k.rm, id]);
      } catch (err) {
        if (goneAlready(err)) {
          continue;
        }
        errs.push(
          new Error(`removing leftover ${k.name} ${id}: ${errorMessage(err)}`, {
            cause: err,
          }),
        );
        continue;
      }
      removed.push(id);
    }
  }
  const error = joinErrors(errs);
  return error === undefined ? { removed } : { removed, error };
}

// SweepResult is what a sweep removed and, when something failed, why.
export interface SweepResult {
  readonly removed: readonly string[];
  readonly error?: Error;
}

// ResourceOwner is what the labels of a resource say about the Run behind it.
// start and namespace are empty for a label that is absent.
export interface ResourceOwner {
  readonly host: string;
  readonly pid: number;
  readonly deadline: string;
  readonly start: string;
  readonly namespace: string;
}

// judge says what is known about the process of a Run: "alive", "dead" or
// "unknown". It is known only when the process number means something here:
// the labels name this host and this process namespace (on macOS neither side
// has one), and the Run labelled the start time of its process. A number whose
// process started at another time is the number of another process, and the
// Run is dead.
function judge(
  o: ResourceOwner,
  host: string,
  processes: ProcessView,
): "alive" | "dead" | "unknown" {
  if (
    o.host !== host ||
    o.pid <= 0 ||
    o.start === "" ||
    o.namespace !== (processes.namespace ?? "")
  ) {
    return "unknown";
  }
  const look = processes.look(o.pid);
  if (!look.running) {
    return "dead";
  }
  if (look.start === undefined) {
    return "unknown";
  }
  return look.start === o.start ? "alive" : "dead";
}

// abandoned reports whether the Run behind the resource is gone: its process
// is known to be dead, or its deadline has passed and its process is not known
// to be alive. A deadline that cannot be read never makes a resource look
// abandoned on its own.
export function abandoned(
  o: ResourceOwner,
  now: Date,
  host: string,
  processes: ProcessView,
): boolean {
  const verdict = judge(o, host, processes);
  if (verdict !== "unknown") {
    return verdict === "dead";
  }
  const dl = parseRFC3339(o.deadline);
  return dl !== undefined && now.getTime() > dl;
}

// parseRFC3339 reads a time as Go's time.Parse(time.RFC3339) does, in
// milliseconds since the epoch, or undefined.
function parseRFC3339(s: string): number | undefined {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(s)
  ) {
    return undefined;
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
}

// goneAlready reports whether a failed removal only says the resource no
// longer exists, which is what a concurrent sweep leaves behind.
export function goneAlready(err: unknown): boolean {
  const msg = errorMessage(err);
  return msg.includes("No such") || msg.includes("not found");
}
