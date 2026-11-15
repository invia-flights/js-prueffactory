// Package docker is a thin wrapper over the `docker` command-line tool.
// It creates and removes the volumes, networks and containers of
// one Run, streams tar archives into volumes and out of containers, and labels
// everything so it can be found and removed again.
//
// The API deliberately has no way to mount a host folder: a
// container mount names a run-owned volume, and data reaches a volume or a
// container only as a tar stream. The CLI is always started with an argument
// array, never through a shell.
//
// Every call takes an AbortSignal where Go takes a context. A call that the
// signal ends fails with "context canceled" or, for a timeout signal, "context
// deadline exceeded", as in Go.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Writable } from "node:stream";

import { quote } from "../gocompat/fmt.ts";
import { ContainerCPUs, ContainerMemoryMB } from "../toolset/toolset.ts";
import {
  cacheVolume,
  createCacheVolume,
  hold,
  listVolumes,
  removeVolumeIfUnused,
  volumeLabel,
} from "./cache.ts";
import {
  byteOrder,
  contextError,
  envKey,
  fastLookupFailure,
  fields,
  hardening,
  LabelDeadline,
  LabelHost,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
  lastLine,
  LimitedBuffer,
  maxCapture,
  NetworkNone,
  resourceLimits,
  trimSpace,
  volumeName,
} from "./common.ts";
import {
  type EndMarker,
  GraceStop,
  MarkerWriter,
  stripMarker,
} from "./marker.ts";
import {
  exec,
  logs,
  removeNetwork,
  removeService,
  running,
  type ServiceSpec,
  startService,
} from "./service.ts";
import type { ProcessView } from "./procid.ts";
import {
  type Leftover,
  type Leftovers,
  leftoverLines,
  noLeftovers,
  type ResourceKind,
} from "./leftovers.ts";
import { goneAlready, type SweepResult, sweepLeftovers } from "./sweep.ts";
import { type File, tarFiles } from "./tar.ts";
import { TarFileStream } from "./tarread.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { appendAll } from "../gocompat/append.ts";
import { isDeadline, withTimeout } from "../gocompat/context.ts";
import { durationString, millisecond } from "../gocompat/time.ts";
import { defaultLimits } from "../limits/limits.ts";

/**
 * DaemonSilentError is the failure of a docker call of the setup check that
 * the daemon did not answer within its limit.
 */
export class DaemonSilentError extends Error {
  constructor(callMs: number) {
    super(
      `the Docker daemon did not answer within ${durationString(BigInt(callMs) * millisecond)}`,
    );
    this.name = "DaemonSilentError";
  }
}

export {
  LabelDeadline,
  LabelHost,
  LabelLock,
  LabelLockTaken,
  LabelPID,
  LabelPIDNamespace,
  LabelPIDStart,
  LabelRunID,
  NetworkNone,
} from "./common.ts";
export { LabelCache, LabelToolsetVersion } from "./cache.ts";
export type { EndMarker } from "./marker.ts";
export type { ServiceSpec } from "./service.ts";
export type { ProcessLook, ProcessView } from "./procid.ts";
export type { SweepResult } from "./sweep.ts";
export { type File, tarFiles } from "./tar.ts";

// Scope identifies the Run that owns what a Driver creates.
export interface Scope {
  readonly runID: string;
  readonly host: string;
  readonly pid: number;
  // pidStart and pidNamespace identify the process behind pid for a sweep that
  // runs later: its start time and, on Linux, its process namespace. A Scope
  // without them labels nothing of the kind, as a build that did not know them.
  readonly pidStart?: string | undefined;
  readonly pidNamespace?: string | undefined;
  // deadline is the start time plus the Budget plus ten minutes. Leftovers of
  // other Runs are removed once it has passed, unless their process is known
  // to run.
  readonly deadline: Date;
}

// envKeys are the only variables handed to the docker CLI: enough for contexts,
// credential helpers and DOCKER_HOST, the SSH agent socket that a daemon behind
// ssh:// needs, and the proxy variables that a daemon behind a proxy needs, in
// both spellings. Nothing else of the host environment, and no container gets
// any of them: a container's environment is only what a spec states.
const envKeys = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION",
  "DOCKER_DEFAULT_PLATFORM",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
];

// env builds the CLI environment, "KEY=value" lines, from an environment
// lookup. It is undefined when none of the keys is set; the CLI then inherits
// the whole environment, as Go's exec does for a nil environment.
export function env(getenv: (name: string) => string): string[] | undefined {
  const out: string[] = [];
  for (const k of envKeys) {
    const v = getenv(k);
    if (v !== "") {
      out.push(k + "=" + v);
    }
  }
  return out.length > 0 ? out : undefined;
}

/** proxySource names, for the Redactor's diagnostics, where the proxy values come from. */
export const proxySource = "docker CLI environment (proxy variables)";

// proxyKeys are the variables of envKeys that hold the address of a proxy, in
// both spellings. NO_PROXY and no_proxy hold a list of hosts, never a
// credential, and registering the words of it would blank out host names.
const proxyKeys = envKeys.filter(
  (k) =>
    k.toUpperCase().endsWith("_PROXY") && !k.toUpperCase().startsWith("NO"),
);

// proxySecrets is what the value of a proxy variable can give away: the value
// itself, the userinfo of a URL (`user:password` or a bare token before the
// `@` of the authority, with or without a scheme) and the password after its
// colon, as written and percent-decoded. It cuts by position, with no pattern
// that a hostile value could make slow.
export function proxySecrets(value: string): string[] {
  if (value === "") return [];
  const out = [value];
  const scheme = value.indexOf("://");
  const rest = scheme < 0 ? value : value.slice(scheme + 3);
  let end = rest.length;
  for (const stop of ["/", "?", "#"]) {
    const at = rest.indexOf(stop);
    if (at >= 0 && at < end) end = at;
  }
  const authority = rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  if (at < 0) return out;
  const userinfo = authority.slice(0, at);
  out.push(userinfo);
  const colon = userinfo.indexOf(":");
  if (colon >= 0) {
    const password = userinfo.slice(colon + 1);
    out.push(password);
    try {
      const decoded = decodeURIComponent(password);
      if (decoded !== password) out.push(decoded);
    } catch {
      // not percent-encoded text: the written form is registered already
    }
  }
  return out.filter((v) => v !== "");
}

// locate finds the docker executable on the PATH the lookup reports.
export function locate(getenv: (name: string) => string): string {
  for (const dir of getenv("PATH").split(delimiter)) {
    if (dir === "") {
      continue;
    }
    const p = join(dir, "docker");
    try {
      const st = statSync(p);
      if (st.isFile() && (st.mode & 0o111) !== 0) {
        return p;
      }
    } catch {
      // not there
    }
  }
  throw new Error(
    "the docker CLI was not found on PATH; install Docker or make `docker` available",
  );
}

// Info is what the Docker daemon reports about itself.
export interface Info {
  readonly serverVersion: string;
  readonly apiVersion: string;
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly os: string;
  readonly arch: string;
}

// MinAPIVersion is the oldest Docker Engine API version js-prueffactory
// supports: the one of Docker Engine 20.10, which has everything the driver
// uses (label filters, internal networks, tar streams through `docker cp -`).
export const MinAPIVersion = "1.41";

// Mount attaches a run-owned volume to a container.
export interface Mount {
  readonly volume: string;
  readonly path: string; // absolute path inside the container
  readonly readOnly?: boolean;
}

// ContainerSpec describes one short-lived container.
export interface ContainerSpec {
  readonly name?: string; // suffix of the container name, unique within the Run
  readonly image: string; // pinned reference, repository@digest
  readonly cmd?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly workDir?: string;
  // network is the run-owned network to join, or NetworkNone. It must be set
  // unless preparation is: an empty network would silently mean Docker's
  // default bridge, with outbound access.
  readonly network?: string;
  // preparation marks a container of the Preparation phase (npm install, the
  // toolset and advisory-database downloads), the only containers that have
  // outbound access. It joins the default bridge and must not name a network.
  readonly preparation?: boolean;
  readonly mounts?: readonly Mount[];
  readonly files?: readonly File[];
  readonly cpus?: number;
  readonly memoryMB?: number;
  // endMarker, when set, lets the container announce that its work is done
  // and gives its process a grace period to exit after that.
  readonly endMarker?: EndMarker;
  // entrypoint replaces the image's entrypoint when set, for an image that
  // bundles a second tool next to the one it starts by default.
  readonly entrypoint?: string;
}

// ContainerResult is what a finished container left behind.
export interface ContainerResult {
  readonly exitCode: number;
  readonly oomKilled: boolean;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  // stdoutTruncated and stderrTruncated say that the stream reached the limit
  // of maxCapture bytes and the rest was dropped. A stream of exactly
  // maxCapture bytes is whole and not flagged. They are optional for the
  // sake of hand-built results; the Driver always sets both.
  readonly stdoutTruncated?: boolean;
  readonly stderrTruncated?: boolean;
  // stoppedAfterGrace is true when the container announced the end of its
  // work with the spec's endMarker, kept running for the whole grace period
  // and was stopped by the driver.
  readonly stoppedAfterGrace: boolean;
}

// ContainerInterrupted is what runContainer throws when the signal ended the
// container's run: the Check's time limit, the Budget or a cancellation. It
// reads as the context error ("context deadline exceeded", "context
// canceled") and keeps what the container had written until then, so that a
// Check that prints its results as it goes can use them.
export class ContainerInterrupted extends Error {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  constructor(signal: AbortSignal, stdout: Buffer, stderr: Buffer) {
    const ctx = contextError(signal);
    super(`docker start: ${ctx.message}`, { cause: ctx });
    this.name = "ContainerInterrupted";
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

// ContainerOutputLost is what runContainer throws when the attach of the CLI
// ended while the container still ran, such as on a lost connection to a
// remote daemon: what the container wrote is incomplete, and its exit code
// says nothing about the tool. The driver waited for the container, bounded by
// the signal, and stopped it at the limit; the output of a tool that exited 0
// is never partial. stdout and stderr keep what reached the CLI.
export class ContainerOutputLost extends Error {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  constructor(stdout: Buffer, stderr: Buffer, stopped: boolean) {
    super(
      "the connection to the container was lost while it was still running, so its output is incomplete" +
        (stopped
          ? "; the container did not end within its time limit and was stopped"
          : ""),
    );
    this.name = "ContainerOutputLost";
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

// CliFailed is what a CLI call throws when it exits with a non-zero code. line
// is the last line of the call's stderr, trimmed: the daemon's own words.
export class CliFailed extends Error {
  readonly line: string;
  constructor(message: string, line: string) {
    super(message);
    this.name = "CliFailed";
    this.line = line;
  }
}

// PullFailed is what pull throws for an image that is not there and could not
// be pulled. line is what the daemon said last. permanent is true for an answer
// that will not change when the pull is tried again: the image does not exist
// or access to it is denied.
export class PullFailed extends Error {
  readonly ref: string;
  readonly line: string;
  readonly permanent: boolean;
  constructor(ref: string, line: string, cause: unknown) {
    super(`cannot pull ${ref}: ${errorMessage(cause)}`, { cause });
    this.name = "PullFailed";
    this.ref = ref;
    this.line = line;
    this.permanent = permanentPullAnswer.test(line);
  }
}

// permanentPullAnswer matches the daemon's and registries' words for an image
// that does not exist or that the caller may not pull. Anything else, such as a
// 5xx answer, a timeout or a lost connection, may pass.
const permanentPullAnswer =
  /\b(?:manifest unknown|name unknown|not found|no such image|does not exist|access denied|denied|unauthorized|forbidden)\b/i;

// lostAttachPollMs is how often the driver asks whether a container whose
// attach ended has ended.
const lostAttachPollMs = 250;

// Stdin is what a CLI call reads: bytes, or a function that writes them into
// the CLI's stdin and resolves when it is done. Without it the CLI reads
// /dev/null.
export type Stdin = Buffer | ((w: Writable) => Promise<void>);

// RunIO says what a CLI call reads and where its output goes.
export interface RunIO {
  readonly stdin?: Stdin;
  readonly stdout?: (p: Buffer) => void;
  readonly stderr?: (p: Buffer) => void;
}

// waitDelay is how long a CLI call waits for its output pipes after the
// process exited or the signal ended it (Go's exec.Cmd.WaitDelay).
const waitDelayMs = 5000;

// Errors of starting a process, worded as Go's syscall errors.
const errnoText: Readonly<Record<string, string>> = {
  ENOENT: "no such file or directory",
  EACCES: "permission denied",
  ENOEXEC: "exec format error",
  EPERM: "operation not permitted",
};

// subcommandGroups are the docker commands that have a subcommand of their
// own: `network create`, `volume rm`.
const subcommandGroups = new Set(["network", "volume", "image", "container"]);

// subcommand names a call by its command and, for a group, its subcommand:
// what an error of the call may say of it. Every other argument can hold a
// secret (the value of an --env, an image name) and is never repeated.
function subcommand(args: readonly string[]): string {
  const [first = "", second = ""] = args;
  return subcommandGroups.has(first) && !second.startsWith("-")
    ? `${first} ${second}`
    : first;
}

function startError(exe: string, err: NodeJS.ErrnoException): Error {
  const text = err.code === undefined ? undefined : errnoText[err.code];
  return new Error(
    text === undefined ? err.message : `fork/exec ${exe}: ${text}`,
    { cause: err },
  );
}

// Counter is shared by a Driver and every copy WithScope makes, like Go's
// *atomic.Int64.
interface Counter {
  n: number;
}

// Driver calls the docker CLI.
export class Driver {
  readonly #exe: string;
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #seq: Counter;
  readonly #warn: (message: string) => void;
  #leftovers: Leftovers = noLeftovers;
  readonly scope: Scope;

  // new Driver(exe, env) is Go's docker.New: the CLI at exe, running with the
  // environment from env() (undefined inherits the process environment).
  constructor(
    exe: string,
    environment: readonly string[] | undefined,
    scope: Scope = { runID: "", host: "", pid: 0, deadline: new Date(0) },
    seq: Counter = { n: 0 },
    warn: (message: string) => void = () => undefined,
  ) {
    this.#exe = exe;
    this.#env =
      environment === undefined
        ? undefined
        : Object.fromEntries(
            environment.map((kv) => {
              const i = kv.indexOf("=");
              return [kv.slice(0, i), kv.slice(i + 1)];
            }),
          );
    this.#seq = seq;
    this.#warn = warn;
    this.scope = scope;
  }

  // secretValues are the values in the environment of the CLI that can be
  // secrets: the proxy addresses, which can carry `user:password@`, and their
  // userinfo. The CLI prints them in its error messages, so the Run registers
  // them with its Redactor before the first Check.
  secretValues(): string[] {
    const out: string[] = [];
    for (const k of proxyKeys) {
      appendAll(out, proxySecrets(this.#env?.[k] ?? ""));
    }
    return out;
  }

  // warn says that a cleanup call failed. The Driver has no log of its own;
  // the one that gave it a warn function (withScope) decides where it goes.
  // The text carries only names this Driver built.
  warn(message: string): void {
    this.#warn(message);
  }

  // leftoverLines are the last lines of stderr for the resources that the
  // Run's last cleanup could not remove: the list and the command that
  // removes everything with the Run's label. Empty when nothing stayed.
  leftoverLines(): string[] {
    return leftoverLines(this.runFilter(), this.#leftovers);
  }

  // withScope returns a Driver whose resources belong to the Run of scope. A
  // cleanup call of that Driver that fails is reported to warn.
  withScope(
    scope: Scope,
    warn: (message: string) => void = () => undefined,
  ): Driver {
    const env =
      this.#env === undefined
        ? undefined
        : Object.entries(this.#env).map(([k, v]) => `${k}=${v ?? ""}`);
    return new Driver(this.#exe, env, scope, this.#seq, warn);
  }

  // name returns the name of a run-owned resource: jspf-<run-id>-<suffix>.
  name(suffix: string): string {
    return "jspf-" + this.scope.runID + "-" + suffix;
  }

  // nextSeq numbers containers that have no name of their own.
  nextSeq(): number {
    return ++this.#seq.n;
  }

  // labels are the --label flags of a run-owned resource. A resource with a
  // time limit of its own, such as a lock, gives its deadline.
  labels(deadline: Date = this.scope.deadline): string[] {
    const args = [
      "--label",
      LabelRunID + "=" + this.scope.runID,
      "--label",
      LabelHost + "=" + this.scope.host,
      "--label",
      `${LabelPID}=${String(this.scope.pid)}`,
      "--label",
      LabelDeadline + "=" + rfc3339(deadline),
    ];
    if (this.scope.pidStart !== undefined) {
      args.push("--label", LabelPIDStart + "=" + this.scope.pidStart);
    }
    if (this.scope.pidNamespace !== undefined) {
      args.push("--label", LabelPIDNamespace + "=" + this.scope.pidNamespace);
    }
    return args;
  }

  // runFilter is the label filter that selects every resource of this Run.
  runFilter(): string {
    return "label=" + LabelRunID + "=" + this.scope.runID;
  }

  // run executes the docker CLI and returns its exit code. A non-zero exit is
  // not an error here, and neither is a process the signal killed: as in Go,
  // that is exit code -1. A signal that has already ended fails the call
  // before anything starts.
  run(
    signal: AbortSignal,
    args: readonly string[],
    io: RunIO = {},
  ): Promise<number> {
    if (signal.aborted) {
      return Promise.reject(contextError(signal));
    }
    // Node refuses such an argument and its error repeats the argument. The
    // call is not made, and the error says nothing of the argument.
    if (args.some((a) => a.includes("\0"))) {
      return Promise.reject(new Error("an argument holds a NUL byte"));
    }
    return new Promise<number>((resolve, reject) => {
      const child = spawn(this.#exe, args, {
        env: this.#env,
        stdio: [io.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      const { stdin, stdout, stderr } = child;
      if (stdout === null || stderr === null) {
        throw new Error("docker: no output pipes");
      }
      let exitCode: number | undefined;
      let startFailed: Error | undefined;
      let stdinError: unknown;
      let stdinBroken = false;
      let forced = false;
      let delay: NodeJS.Timeout | undefined;
      const startDelay = (): void => {
        delay ??= setTimeout(() => {
          forced = true;
          stdout.destroy();
          stderr.destroy();
        }, waitDelayMs);
      };
      const onAbort = (): void => {
        child.kill("SIGKILL");
        startDelay();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      stdout.on("data", (p: Buffer) => io.stdout?.(p));
      stderr.on("data", (p: Buffer) => io.stderr?.(p));
      child.on("error", (err: NodeJS.ErrnoException) => {
        if (exitCode === undefined && child.pid === undefined) {
          startFailed = signal.aborted
            ? contextError(signal)
            : startError(this.#exe, err);
        }
      });
      child.on("exit", (code) => {
        exitCode = code ?? -1;
        startDelay();
      });
      stdin?.on("error", () => {
        stdinBroken = true;
      });
      const stdinDone =
        io.stdin === undefined || stdin === null
          ? Promise.resolve()
          : feed(stdin, io.stdin);
      stdinDone.catch((err: unknown) => {
        stdinError = err;
      });
      child.on("close", (code) => {
        clearTimeout(delay);
        signal.removeEventListener("abort", onAbort);
        void stdinDone
          .catch(() => undefined)
          .then(() => {
            if (startFailed !== undefined) {
              reject(startFailed);
              return;
            }
            const c = exitCode ?? code ?? -1;
            if (c !== 0) {
              resolve(c);
            } else if (stdinError !== undefined && !stdinBroken) {
              // Go: the error of copying stdin, when the process succeeded.
              reject(
                stdinError instanceof Error
                  ? stdinError
                  : new Error(errorMessage(stdinError)),
              );
            } else if (forced) {
              reject(new Error("exec: WaitDelay expired before I/O complete"));
            } else {
              resolve(0);
            }
          });
      });
    });
  }

  // output runs the CLI and returns its stdout, failing on a non-zero exit.
  async output(
    signal: AbortSignal,
    args: readonly string[],
    stdin?: Stdin,
  ): Promise<Buffer> {
    const out: Buffer[] = [];
    const errb: Buffer[] = [];
    let code: number;
    try {
      code = await this.run(signal, args, {
        ...(stdin === undefined ? {} : { stdin }),
        stdout: (p) => out.push(p),
        stderr: (p) => errb.push(p),
      });
    } catch (err) {
      throw new Error(`docker ${args[0] ?? ""}: ${errorMessage(err)}`, {
        cause: err,
      });
    }
    if (code !== 0) {
      const line = lastLine(Buffer.concat(errb).toString());
      throw new CliFailed(
        `docker ${subcommand(args)} failed (exit ${String(code)}): ${line}`,
        line,
      );
    }
    return Buffer.concat(out);
  }

  // preflight checks that the daemon is reachable and reads its facts. Each
  // docker call has callMs milliseconds; a daemon that does not answer in time
  // fails the check with a DaemonSilentError. An ended signal fails it with
  // the signal's own error.
  async preflight(
    signal: AbortSignal,
    callMs: number = defaultLimits.preflightCallMs,
  ): Promise<Info> {
    // timed runs one call under its own limit, and tells the limit from the
    // end of the Run's signal, which is not the daemon's fault. A CLI that
    // was killed at the limit has an exit code, which is not an answer.
    const timed = async <T>(
      call: (s: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const ctx = withTimeout(signal, BigInt(callMs) * millisecond);
      try {
        const answer = await call(ctx.signal).catch((err: unknown) => {
          throw isDeadline(ctx.signal) && !signal.aborted
            ? new DaemonSilentError(callMs)
            : err;
        });
        if (isDeadline(ctx.signal) && !signal.aborted) {
          throw new DaemonSilentError(callMs);
        }
        return answer;
      } finally {
        ctx.cancel();
      }
    };
    const out: Buffer[] = [];
    const errb: Buffer[] = [];
    let code: number;
    try {
      code = await timed((s) =>
        this.run(s, ["info", "--format", "{{json .}}"], {
          stdout: (p) => out.push(p),
          stderr: (p) => errb.push(p),
        }),
      );
    } catch (err) {
      if (err instanceof DaemonSilentError) {
        throw err;
      }
      throw new Error(`cannot run docker: ${errorMessage(err)}`, {
        cause: err,
      });
    }
    if (code !== 0) {
      throw new Error(
        `the Docker daemon is not reachable: ${daemonProblem(Buffer.concat(errb).toString())}`,
      );
    }
    const raw = parseJSONObject(Buffer.concat(out), "docker info");
    const info = {
      serverVersion: stringField(raw, "ServerVersion"),
      apiVersion: "",
      cpus: numberField(raw, "NCPU"),
      memoryBytes: numberField(raw, "MemTotal"),
      os: stringField(raw, "OSType"),
      arch: stringField(raw, "Architecture"),
    };

    let vout: Buffer;
    try {
      vout = await timed((s) =>
        this.output(s, ["version", "--format", "{{json .Server}}"]),
      );
    } catch (err) {
      if (err instanceof DaemonSilentError) {
        throw err;
      }
      throw new Error(
        `the Docker daemon is not reachable: ${errorMessage(err)}`,
        {
          cause: err,
        },
      );
    }
    info.apiVersion = stringField(
      parseJSONObject(vout, "docker version"),
      "ApiVersion",
    );
    if (!apiAtLeast(info.apiVersion, MinAPIVersion)) {
      throw new Error(
        `the Docker daemon speaks API ${info.apiVersion}, but js-prueffactory needs API ${MinAPIVersion} or newer (Docker Engine 20.10); update Docker`,
      );
    }
    return info;
  }

  // pull makes sure an image is present locally, with one attempt to pull it.
  // Images are pulled by digest, so an image that exists is exactly the pinned
  // one. A failed pull throws PullFailed; the Preparation phase tries again.
  async pull(signal: AbortSignal, ref: string): Promise<void> {
    try {
      await this.output(signal, [
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        ref,
      ]);
      return;
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
    }
    try {
      await this.output(signal, ["pull", "--quiet", ref]);
    } catch (err) {
      throw new PullFailed(
        ref,
        err instanceof CliFailed ? err.line : errorMessage(err),
        err,
      );
    }
  }

  // createVolume creates a run-owned volume and returns its name.
  async createVolume(signal: AbortSignal, suffix: string): Promise<string> {
    const name = this.name(suffix);
    await this.output(signal, ["volume", "create", ...this.labels(), name]);
    return name;
  }

  // createNetwork creates a run-owned network and returns its name. An
  // internal network has no route to the outside.
  async createNetwork(
    signal: AbortSignal,
    suffix: string,
    internal: boolean,
  ): Promise<string> {
    const name = this.name(suffix);
    const args = ["network", "create"];
    if (internal) {
      args.push("--internal");
    }
    appendAll(args, this.labels());
    args.push(name);
    await this.output(signal, args);
    return name;
  }

  // runContainer creates a container, copies the spec's files into it, runs it
  // to completion and removes it again, whatever happens.
  async runContainer(
    signal: AbortSignal,
    spec: ContainerSpec,
  ): Promise<ContainerResult> {
    for (const m of spec.mounts ?? []) {
      if (!volumeName.test(m.volume)) {
        throw new Error(
          `refusing to mount ${quote(m.volume)}: containers may only mount run-owned volumes, never host paths`,
        );
      }
    }
    const netArgs = networkArgs(spec);
    const envs = spec.env ?? {};
    for (const k of Object.keys(envs)) {
      if (!envKey.test(k)) {
        throw new Error(
          `refusing to pass the environment variable ${quote(k)} to a container`,
        );
      }
    }
    const suffix =
      spec.name !== undefined && spec.name !== ""
        ? spec.name
        : `c${String(this.nextSeq())}`;
    const name = this.name(suffix);

    const args = ["create", "--name", name, "--pull", "never"];
    appendAll(args, this.labels());
    appendAll(args, hardening());
    appendAll(args, netArgs);
    // Every container is limited, whatever the caller asks for.
    let cpus = spec.cpus ?? 0;
    let memoryMB = spec.memoryMB ?? 0;
    if (cpus <= 0 || cpus > ContainerCPUs) {
      cpus = ContainerCPUs;
    }
    if (memoryMB <= 0 || memoryMB > ContainerMemoryMB) {
      memoryMB = ContainerMemoryMB;
    }
    appendAll(args, resourceLimits(cpus, memoryMB));
    if (spec.workDir !== undefined && spec.workDir !== "") {
      args.push("--workdir", spec.workDir);
    }
    for (const m of spec.mounts ?? []) {
      args.push(
        "--volume",
        m.volume + ":" + m.path + (m.readOnly === true ? ":ro" : ""),
      );
    }
    for (const k of Object.keys(envs).sort(byteOrder)) {
      args.push("--env", k + "=" + (envs[k] ?? ""));
    }
    if (spec.entrypoint !== undefined && spec.entrypoint !== "") {
      args.push("--entrypoint", spec.entrypoint);
    }
    args.push(spec.image);
    appendAll(args, spec.cmd ?? []);

    await this.output(signal, args);
    try {
      if (spec.files !== undefined && spec.files.length > 0) {
        await this.output(
          signal,
          ["cp", "-", name + ":/"],
          await tarFiles(spec.files),
        );
      }

      const out = new LimitedBuffer(maxCapture);
      const errb = new LimitedBuffer(maxCapture);
      let stdout = (p: Buffer): void => {
        out.write(p);
      };
      let stderr = (p: Buffer): void => {
        errb.write(p);
      };
      let grace: GraceStop | undefined;
      const marker =
        spec.endMarker !== undefined && spec.endMarker.text !== ""
          ? Buffer.from(spec.endMarker.text)
          : undefined;
      if (marker !== undefined && spec.endMarker !== undefined) {
        const g = new GraceStop(spec.endMarker.graceMs, () =>
          this.#stopContainer(name),
        );
        grace = g;
        const mo = new MarkerWriter(stdout, marker, () => {
          g.seen();
        });
        const me = new MarkerWriter(stderr, marker, () => {
          g.seen();
        });
        stdout = (p) => {
          mo.write(p);
        };
        stderr = (p) => {
          me.write(p);
        };
      }
      try {
        await this.run(signal, ["start", "--attach", name], { stdout, stderr });
      } catch (err) {
        if (signal.aborted) {
          throw new ContainerInterrupted(signal, out.bytes(), errb.bytes());
        }
        throw err;
      } finally {
        await grace?.cancel();
      }
      if (signal.aborted) {
        // The signal ended the attached CLI: the container did not finish.
        throw new ContainerInterrupted(signal, out.bytes(), errb.bytes());
      }
      const state = await this.#containerState(signal, name);
      if (state.Running === true) {
        // The attach ended and the container did not: its output is cut.
        throw await this.#lostOutput(signal, name, out, errb);
      }
      let resOut = out.bytes();
      let resErr = errb.bytes();
      if (marker !== undefined) {
        resOut = stripMarker(resOut, marker);
        resErr = stripMarker(resErr, marker);
      }
      return {
        exitCode: numberField(state, "ExitCode"),
        oomKilled: state.OOMKilled === true,
        stdout: resOut,
        stderr: resErr,
        stdoutTruncated: out.truncated,
        stderrTruncated: errb.truncated,
        stoppedAfterGrace: grace?.didStop ?? false,
      };
    } finally {
      await this.removeContainer(name);
    }
  }

  // containerState reads the State of a container.
  async #containerState(
    signal: AbortSignal,
    name: string,
  ): Promise<Record<string, unknown>> {
    const inspect = await this.output(signal, [
      "inspect",
      "--format",
      "{{json .State}}",
      name,
    ]);
    try {
      return parseJSONObject(inspect, "");
    } catch (err) {
      throw new Error(`cannot read container state: ${errorMessage(err)}`, {
        cause: err,
      });
    }
  }

  // lostOutput is what runContainer throws for a container that still runs
  // after its attach ended. It waits for the container to end, bounded by the
  // signal; at the limit it stops the container. A signal that is a
  // cancellation (and no time limit) ends the wait as an interruption, like
  // any other point of the container's run.
  async #lostOutput(
    signal: AbortSignal,
    name: string,
    out: LimitedBuffer,
    errb: LimitedBuffer,
  ): Promise<Error> {
    for (;;) {
      if (await pause(signal, lostAttachPollMs)) {
        break;
      }
      let state: Record<string, unknown>;
      try {
        state = await this.#containerState(signal, name);
      } catch {
        if (signal.aborted) {
          break;
        }
        // The daemon cannot be asked either: the output stays lost.
        return new ContainerOutputLost(out.bytes(), errb.bytes(), false);
      }
      if (state.Running !== true) {
        return new ContainerOutputLost(out.bytes(), errb.bytes(), false);
      }
    }
    await this.#stopContainer(name);
    if (contextError(signal).message === "context canceled") {
      return new ContainerInterrupted(signal, out.bytes(), errb.bytes());
    }
    return new ContainerOutputLost(out.bytes(), errb.bytes(), true);
  }

  // removeContainer removes a container with its anonymous volumes, with its
  // own 30-second limit, whatever the caller's signal says. A failure is
  // reported to warn and not thrown: the cleanup at the end of the Run tries
  // again.
  async removeContainer(name: string): Promise<void> {
    try {
      await this.output(AbortSignal.timeout(30_000), [
        "rm",
        "--force",
        "--volumes",
        name,
      ]);
    } catch (err) {
      if (!goneAlready(err)) {
        this.warn(`warning: could not remove container ${name}`);
      }
    }
  }

  // stopContainer stops a running container: SIGTERM, and SIGKILL after two
  // seconds. A process that is PID 1 of its container ignores SIGTERM unless
  // it handles it, so the kill is what usually ends it.
  async #stopContainer(name: string): Promise<void> {
    try {
      await this.output(AbortSignal.timeout(30_000), [
        "stop",
        "--time",
        "2",
        name,
      ]);
    } catch (err) {
      if (!goneAlready(err)) {
        this.warn(`warning: could not stop container ${name}`);
      }
    }
  }

  // putTar streams a tar archive into a run-owned volume. It uses a
  // short-lived container, created from image but never started, that has the
  // volume mounted. writeTar writes the archive into the stream it is given
  // and resolves when it is done; the stream is ended afterwards if it has
  // not ended it itself.
  async putTar(
    signal: AbortSignal,
    volume: string,
    image: string,
    writeTar: (w: Writable) => Promise<void>,
  ): Promise<void> {
    if (!volumeName.test(volume)) {
      throw new Error(
        `refusing to write into ${quote(volume)}: not a run-owned volume`,
      );
    }
    const name = this.name(`loader${String(this.nextSeq())}`);
    const args = ["create", "--name", name, "--pull", "never"];
    appendAll(args, this.labels());
    appendAll(args, hardening());
    args.push(
      "--network",
      NetworkNone,
      "--volume",
      volume + ":/volume",
      image,
      "true",
    );
    await this.output(signal, args);
    try {
      await this.output(signal, ["cp", "-", name + ":/volume"], writeTar);
    } finally {
      await this.removeContainer(name);
    }
  }

  // streamVolumeFile copies one file out of a run-owned volume as a stream and
  // hands its bytes to onData one piece at a time, so the caller never holds
  // the whole file. It uses a short-lived container, created from image but
  // never started, that has the volume mounted read-only at the folder of
  // path, and `docker cp CONTAINER:PATH -`. onData returns false to say that
  // nothing more is wanted, and the copy is stopped. It resolves with the
  // size the file has, or null when there is no such file or the copy failed
  // before the size was known; a copy that ends early after that resolves
  // with the size all the same, and the caller compares it with what came.
  async streamVolumeFile(
    signal: AbortSignal,
    spec: {
      readonly name: string;
      readonly image: string;
      readonly volume: string;
      readonly path: string;
    },
    onData: (bytes: Buffer) => boolean,
  ): Promise<number | null> {
    if (!volumeName.test(spec.volume)) {
      throw new Error(
        `refusing to read from ${quote(spec.volume)}: not a run-owned volume`,
      );
    }
    const name = this.name(spec.name);
    const slash = spec.path.lastIndexOf("/");
    const folder = slash <= 0 ? "/" : spec.path.slice(0, slash);
    const args = ["create", "--name", name, "--pull", "never"];
    appendAll(args, this.labels());
    appendAll(args, hardening());
    args.push(
      "--network",
      NetworkNone,
      "--volume",
      spec.volume + ":" + folder + ":ro",
      spec.image,
      "true",
    );
    await this.output(signal, args);
    try {
      const stop = new AbortController();
      const tar = new TarFileStream((bytes) => {
        const wanted = onData(bytes);
        if (!wanted) {
          stop.abort();
        }
        return wanted;
      });
      await this.run(
        AbortSignal.any([signal, stop.signal]),
        ["cp", name + ":" + spec.path, "-"],
        {
          stdout: (p) => {
            tar.push(p);
          },
        },
      );
      return tar.size;
    } finally {
      await this.removeContainer(name);
    }
  }

  // removeRunResources removes every container, network and volume that
  // carries this Run's label, one by one. It ignores the caller's
  // cancellation, so a cancelled Run still cleans up, and has a limit of two
  // minutes. A call that fails is reported to warn with the resource's name
  // and the resource is kept as a leftover (leftoverLines); the method does
  // not throw for it.
  async removeRunResources(): Promise<void> {
    const signal = AbortSignal.timeout(120_000);
    const left: Leftover[] = [];
    const unlisted: ResourceKind[] = [];
    // --format names the resources: warnings and the leftover list carry
    // names, not IDs. There is no --quiet next to it: the CLI ignores
    // --format when --quiet is set and prints IDs, which this loop would skip.
    const filter = this.runFilter();
    const kinds: [ResourceKind, string[], string[]][] = [
      [
        "container",
        ["ps", "--all", "--filter", filter, "--format", "{{.Names}}"],
        ["rm", "--force", "--volumes"],
      ],
      [
        "network",
        ["network", "ls", "--filter", filter, "--format", "{{.Name}}"],
        ["network", "rm"],
      ],
      [
        "volume",
        ["volume", "ls", "--filter", filter, "--format", "{{.Name}}"],
        ["volume", "rm", "--force"],
      ],
    ];
    for (const [kind, list, rm] of kinds) {
      let names: string[];
      try {
        names = fields((await this.output(signal, list)).toString());
      } catch {
        this.warn(`warning: could not list the ${kind}s of this Run`);
        unlisted.push(kind);
        continue;
      }
      for (const name of names) {
        if (!volumeName.test(name)) {
          // Not a name this Driver built, so not something to pass on.
          continue;
        }
        try {
          await this.output(signal, [...rm, name]);
        } catch (err) {
          if (goneAlready(err)) {
            continue;
          }
          this.warn(`warning: could not remove ${kind} ${name}`);
          left.push({ kind, name });
        }
      }
    }
    this.#leftovers = { left, unlisted };
  }

  // The methods below live in cache.ts, service.ts and sweep.ts, like the Go
  // files they port.

  createCacheVolume(
    signal: AbortSignal,
    name: string,
    labels: Readonly<Record<string, string>>,
  ): Promise<void> {
    return createCacheVolume(this, signal, name, labels);
  }

  cacheVolume(signal: AbortSignal, kind: string): Promise<string> {
    return cacheVolume(this, signal, kind);
  }

  listVolumes(signal: AbortSignal, filter: string): Promise<string[]> {
    return listVolumes(this, signal, filter);
  }

  volumeLabel(signal: AbortSignal, name: string, key: string): Promise<string> {
    return volumeLabel(this, signal, name, key);
  }

  removeVolumeIfUnused(signal: AbortSignal, name: string): Promise<boolean> {
    return removeVolumeIfUnused(this, signal, name);
  }

  hold(
    signal: AbortSignal,
    suffix: string,
    image: string,
    volume: string,
    mountPath: string,
  ): Promise<void> {
    return hold(this, signal, suffix, image, volume, mountPath);
  }

  startService(signal: AbortSignal, spec: ServiceSpec): Promise<string> {
    return startService(this, signal, spec);
  }

  exec(
    signal: AbortSignal,
    container: string,
    ...cmd: string[]
  ): Promise<ContainerResult> {
    return exec(this, signal, container, cmd);
  }

  running(signal: AbortSignal, container: string): Promise<boolean> {
    return running(this, signal, container);
  }

  logs(signal: AbortSignal, container: string): Promise<string> {
    return logs(this, signal, container);
  }

  removeService(container: string): Promise<void> {
    return removeService(this, container);
  }

  removeNetwork(network: string): Promise<void> {
    return removeNetwork(this, network);
  }

  sweepLeftovers(
    signal: AbortSignal,
    now: Date,
    host: string,
    processes?: ProcessView,
  ): Promise<SweepResult> {
    return sweepLeftovers(this, signal, now, host, processes);
  }
}

// pause waits for ms, or until the signal aborts, and says whether it did.
function pause(signal: AbortSignal, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true);
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve(signal.aborted);
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

// feed writes stdin into the CLI's stdin and ends it, also after a failure.
async function feed(w: Writable, stdin: Stdin): Promise<void> {
  try {
    if (typeof stdin === "function") {
      await stdin(w);
    } else {
      await new Promise<void>((resolve, reject) => {
        w.write(stdin, (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }
  } finally {
    w.end();
  }
}

// rfc3339 formats a time as Go's time.RFC3339 in UTC: whole seconds and "Z".
export function rfc3339(t: Date): string {
  return t.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// apiAtLeast compares "major.minor" API versions. An unreadable version is
// treated as too old.
export function apiAtLeast(have: string, want: string): boolean {
  // Go reads both with fmt.Sscanf("%d.%d"): spaces before a number are
  // skipped, a sign is allowed and anything after the minor is ignored.
  const parse = (v: string): [number, number] | undefined => {
    const m = /^[ \t\r]*([+-]?\d+)\.[ \t\r]*([+-]?\d+)/.exec(v);
    return m ? [Number(m[1]), Number(m[2])] : undefined;
  };
  const h = parse(have);
  const w = parse(want);
  if (h === undefined || w === undefined) {
    return false;
  }
  return h[0] > w[0] || (h[0] === w[0] && h[1] >= w[1]);
}

function daemonProblem(stderr: string): string {
  for (const l of stderr.split("\n")) {
    if (
      l.includes("Cannot connect") ||
      l.includes("failed to connect") ||
      l.includes("error during connect")
    ) {
      return trimSpace(l);
    }
  }
  return lastLine(stderr);
}

// networkArgs returns the --network flags for a spec, or throws if the spec
// does not make its network access explicit.
function networkArgs(spec: ContainerSpec): string[] {
  const network = spec.network ?? "";
  const preparation = spec.preparation === true;
  if (preparation && network !== "") {
    throw new Error(
      "a container is either a Preparation container on the default bridge or on a named network, not both: the network must be explicit",
    );
  }
  if (preparation) {
    return [];
  }
  if (network === NetworkNone) {
    return ["--network", network];
  }
  if (volumeName.test(network)) {
    return ["--network", network, ...fastLookupFailure()];
  }
  if (network === "") {
    throw new Error(
      "the container names no network and is not a Preparation container: the network must be explicit",
    );
  }
  throw new Error(
    `refusing to join the network ${quote(network)}: a container may only join a run-owned network or none`,
  );
}

// parseJSONObject reads the JSON object a --format '{{json …}}' printed. what
// names the command for the error, as Go's "cannot read `docker info` output".
function parseJSONObject(data: Buffer, what: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(data.toString());
  } catch (err) {
    if (what === "") {
      throw err;
    }
    throw new Error(`cannot read \`${what}\` output: ${errorMessage(err)}`, {
      cause: err,
    });
  }
  return typeof v === "object" && v !== null
    ? (v as Record<string, unknown>)
    : {};
}

function stringField(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  return typeof v === "string" ? v : "";
}

function numberField(o: Record<string, unknown>, key: string): number {
  const v = o[key];
  return typeof v === "number" ? v : 0;
}
