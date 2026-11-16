// Rules and helpers that the files of the Docker driver share. They hold no
// state and import nothing of the driver, so driver.ts, cache.ts, service.ts
// and sweep.ts can all use them without import cycles.

import { quote } from "../gocompat/fmt.ts";
import { compareBytes, trimSpace } from "../gocompat/strings.ts";

// Label keys stamped on every run-owned resource.
export const LabelRunID = "js-prueffactory.run-id";
export const LabelHost = "js-prueffactory.host";
export const LabelPID = "js-prueffactory.pid";
export const LabelDeadline = "js-prueffactory.deadline";
// LabelPIDStart and LabelPIDNamespace say which process the pid label means:
// when it started and, on Linux, in which process namespace. A Run of an older
// build has neither.
export const LabelPIDStart = "js-prueffactory.pid-start";
export const LabelPIDNamespace = "js-prueffactory.pid-namespace";
// LabelLock names the lock that a lock container stands for, and LabelLockTaken
// is the time its holder took it. Both are on lock containers only.
export const LabelLock = "js-prueffactory.lock";
export const LabelLockTaken = "js-prueffactory.lock-taken";

// ownedName is a resource this tool names: jspf-<run-id>-<suffix> for a
// container, a volume or a network of a Run, or a cache volume. Mounts,
// networks, containers and tar targets must match it, so no host path and no
// foreign network or container ever reaches the docker CLI.
const ownedName = /^jspf-[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export function isOwnedName(name: string): boolean {
  return ownedName.test(name);
}
// subcommandGroups are the docker commands that have a subcommand of their
// own: `network create`, `volume rm`.
const subcommandGroups = new Set(["network", "volume", "image", "container"]);

const callActions = new Map([
  ["pull", "pulling the image"],
  ["image inspect", "looking for the image"],
  ["create", "creating the container"],
  ["start", "starting the container"],
  ["stop", "stopping the container"],
  ["kill", "stopping the container"],
  ["wait", "waiting for the container"],
  ["rm", "removing the container"],
  ["inspect", "reading the state of the container"],
  ["exec", "running a command in the container"],
  ["logs", "reading the output of the container"],
  ["cp", "copying files to or from the container"],
  ["ps", "listing the containers"],
  ["volume create", "creating the volume"],
  ["volume rm", "removing the volume"],
  ["volume ls", "listing the volumes"],
  ["network create", "creating the network"],
  ["network rm", "removing the network"],
  ["network ls", "listing the networks"],
  ["info", "reading the facts of the Docker daemon"],
  ["version", "reading the version of the Docker daemon"],
]);

// callWords says in words what a call of the docker CLI does, as the start of
// an error text: "creating the container", "removing the volume". The error of
// a call names the action and the kind of resource, never the command, a flag
// or an argument: an argument can hold a secret (the value of an --env, the
// name of an image), and the daemon's own line follows the words and says why
// (spec 25, ticket 18; spec 21, ticket 24).
export function callWords(args: readonly string[]): string {
  const [first = "", second = ""] = args;
  const key =
    subcommandGroups.has(first) && !second.startsWith("-")
      ? `${first} ${second}`
      : first;
  return callActions.get(key) ?? "calling the Docker CLI";
}

// aliasName is what a network alias may be: never something that starts like
// an option.
export const aliasName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
// envKey is what an environment variable of a container may be called.
const envKey = /^[A-Za-z_][A-Za-z0-9_]*$/;

// environmentFlags checks the environment of a container (who is "container"
// or "Service") and returns its --env flags in byte order of the names. A name
// outside letters, digits and the underscore (it could hold an equals sign or
// start like an option) and a value with a NUL byte are refused before
// anything is called; the error names the variable and never its value.
export function environmentFlags(
  env: Readonly<Record<string, string>> | undefined,
  who: "container" | "Service",
): string[] {
  const envs = env ?? {};
  const keys = Object.keys(envs);
  for (const k of keys) {
    if (!envKey.test(k)) {
      throw new Error(
        `refusing to pass the environment variable ${quote(k)} to a ${who}`,
      );
    }
    if ((envs[k] ?? "").includes("\0")) {
      throw new Error(
        `refusing to pass the environment variable ${quote(k)} to a ${who}: its value holds a NUL byte`,
      );
    }
  }
  const flags: string[] = [];
  for (const k of keys.sort(compareBytes)) {
    flags.push("--env", k + "=" + (envs[k] ?? ""));
  }
  return flags;
}

// clampLimits is what a container is limited to: the CPUs and the memory it
// asked for, or the most the Driver allows when it asked for nothing, for zero
// or less, or for more.
export function clampLimits(
  want: { readonly cpus?: number; readonly memoryMB?: number },
  most: { readonly cpus: number; readonly memoryMB: number },
): { cpus: number; memoryMB: number } {
  const cpus = want.cpus ?? 0;
  const memoryMB = want.memoryMB ?? 0;
  return {
    cpus: cpus <= 0 || cpus > most.cpus ? most.cpus : cpus,
    memoryMB:
      memoryMB <= 0 || memoryMB > most.memoryMB ? most.memoryMB : memoryMB,
  };
}

// maxCapture is the most a container's stdout or stderr is kept of: 32 MiB.
export const maxCapture = 32 << 20;

// NetworkNone is the Network of a container that needs no network at all.
export const NetworkNone = "none";

// maxPIDs bounds the processes of one container, so a fork bomb in project code
// cannot exhaust the host.
const maxPIDs = 4096;

// keptCapabilities are what a container keeps of Docker's default capabilities.
// npm installs as root (chown, setuid/setgid for tools that drop privileges),
// and Service images start as root and step down to their own user. Everything
// else goes: no raw sockets, no mknod, no chroot, no audit, no changing of file
// capabilities.
const keptCapabilities = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "SETGID",
  "SETUID",
];

// hardening are the create flags every container gets: no gaining of privileges
// through setuid binaries, a reduced capability set and a bound on the number
// of processes.
export function hardening(): string[] {
  const args = [
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(maxPIDs),
    "--cap-drop",
    "ALL",
  ];
  for (const c of keptCapabilities) {
    args.push("--cap-add", c);
  }
  return args;
}

// fastLookupFailure are the resolver options of every container on the Run's
// internal network. There, a lookup of a host that is not a Run Service takes
// 5 s and ends in EAI_AGAIN by default, which turns a test that calls out into
// a Mocha timeout instead of a connection error. One attempt of one second
// makes it fail after about 1.1 s; Run Service names still resolve at once.
export function fastLookupFailure(): string[] {
  return ["--dns-opt", "timeout:1", "--dns-opt", "attempts:1"];
}

// logSize is the most that the daemon keeps of the output of one container:
// two files of 64 MiB ("m" is MiB for Docker). The tool reads the output
// through the attached stream and the tail of a Service's log through
// `docker logs`; neither depends on what the daemon drops from the start of
// an old log.
const logSize = "64m";
const logFiles = "2";

// resourceLimits are the create flags that bound what one container takes of
// the host: its CPUs, its memory, no swap beyond the memory (with --memory
// alone Docker allows as much swap again, so a program that allocates without
// end pushes the host into swap before it is stopped) and a log of bounded
// size (the daemon's default keeps everything a Suite prints).
export function resourceLimits(cpus: number, memoryMB: number): string[] {
  const memory = `${String(memoryMB)}m`;
  return [
    "--cpus",
    String(cpus),
    "--memory",
    memory,
    "--memory-swap",
    memory,
    "--log-driver",
    "json-file",
    "--log-opt",
    `max-size=${logSize}`,
    "--log-opt",
    `max-file=${logFiles}`,
  ];
}

// trimSpace and fields are Go's strings.TrimSpace and strings.Fields;
// byteOrder is Go's byte-wise string order. They live in gocompat.
export { fields, trimSpace } from "../gocompat/strings.ts";
export { compareBytes as byteOrder } from "../gocompat/strings.ts";

// lastLine is the last line of a command's stderr, trimmed.
export function lastLine(s: string): string {
  const lines = trimSpace(s).split("\n");
  return trimSpace(lines[lines.length - 1] ?? "");
}

// LimitedBuffer keeps at most max bytes and drops the rest. truncated says
// whether it dropped any: output of exactly max bytes is kept whole and is
// not truncated.
export class LimitedBuffer {
  readonly #max: number;
  readonly #chunks: Buffer[] = [];
  #len = 0;
  #truncated = false;

  constructor(max: number) {
    this.#max = max;
  }

  write(p: Buffer): void {
    const room = this.#max - this.#len;
    if (room > 0) {
      const part = p.subarray(0, Math.min(room, p.length));
      this.#chunks.push(part);
      this.#len += part.length;
    }
    if (p.length > Math.max(room, 0)) {
      this.#truncated = true;
    }
  }

  get truncated(): boolean {
    return this.#truncated;
  }

  bytes(): Buffer {
    return Buffer.concat(this.#chunks, this.#len);
  }
}

// contextError is what a Go context reports when the signal has ended a call:
// "context deadline exceeded" for a timeout, "context canceled" otherwise. The
// signal's reason is kept as the cause.
export function contextError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  const timeout = reason instanceof Error && reason.name === "TimeoutError";
  return new Error(timeout ? "context deadline exceeded" : "context canceled", {
    cause: reason,
  });
}

// joinErrors is Go's errors.Join: undefined for no errors, else one error whose
// message has one line per error.
export function joinErrors(errs: readonly Error[]): Error | undefined {
  if (errs.length === 0) {
    return undefined;
  }
  if (errs.length === 1) {
    return errs[0];
  }
  return new AggregateError(errs, errs.map((e) => e.message).join("\n"));
}
