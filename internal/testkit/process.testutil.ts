// The real program as a child process, for the tests that no in-process call
// of cli.main can make: signals, a closed pipe, the entry script itself. The
// child is `node bin/js-prueffactory.js` with exactly the environment the test
// gives it; with a stand-in docker on its PATH it never needs a daemon.
//
//   const docker = standInDocker(t, { containers: [{ match: { name: "x" }, hang: true }] });
//   const program = startProgram(t, { args: ["test", dir], env: standInEnv(t, docker, tmp) });
//   await program.signalWhen("SIGINT", () => containerStarted(docker, "x"), "x to start");
//   const r = await program.result;   // code, signal, stdout, stderr, timedOut
//
// Every program has a time limit and is killed with SIGKILL when it outlives
// it (`timedOut` is then true) or when the test ends before it did.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

import type { StandInDocker } from "./docker.testutil.ts";

/** entryScript is the installed command, as a file path. */
export const entryScript = fileURLToPath(
  new URL("../../bin/js-prueffactory.js", import.meta.url),
);

/** ProgramOptions says how to start the program. */
export interface ProgramOptions {
  /** args are the arguments of the command, after its name. */
  readonly args?: readonly string[];
  /** env is the whole environment of the child: nothing is inherited. */
  readonly env: Readonly<Record<string, string>>;
  /** execArgv are Node's own arguments, before the script (`--import` ...). */
  readonly execArgv?: readonly string[];
  /** script defaults to the entry script, bin/js-prueffactory.js. */
  readonly script?: string;
  /** cwd is the working folder of the child; default the test's own. */
  readonly cwd?: string;
  /** timeoutMs is the time limit of the whole program. Default 120 s. */
  readonly timeoutMs?: number;
}

/** ProgramResult is how a program ended. */
export interface ProgramResult {
  /** code is the exit code; null when a signal ended the program. */
  readonly code: number | null;
  /** signal is the signal that ended the program, or null. */
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  /** timedOut says that the time limit killed the program. */
  readonly timedOut: boolean;
}

const pollMs = 20;

/** Program is a started child process. */
export class Program {
  readonly #child: ChildProcess;
  #stdout = "";
  #stderr = "";
  #exited = false;
  #timedOut = false;
  /** result settles when the program has ended, and never rejects. */
  readonly result: Promise<ProgramResult>;

  constructor(t: TestContext, options: ProgramOptions) {
    const child = spawn(
      process.execPath,
      [
        ...(options.execArgv ?? []),
        options.script ?? entryScript,
        ...(options.args ?? []),
      ],
      {
        env: { ...options.env },
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (s: string) => {
      this.#stdout += s;
    });
    child.stderr.on("data", (s: string) => {
      this.#stderr += s;
    });

    const limit = setTimeout(() => {
      this.#timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 120_000);
    limit.unref();
    this.result = new Promise((resolve) => {
      // `close` comes after both streams ended, so the output is complete.
      child.on("close", (code, signal) => {
        clearTimeout(limit);
        this.#exited = true;
        resolve({
          code,
          signal,
          stdout: this.#stdout,
          stderr: this.#stderr,
          timedOut: this.#timedOut,
        });
      });
      child.on("error", (error) => {
        clearTimeout(limit);
        this.#exited = true;
        resolve({
          code: null,
          signal: null,
          stdout: this.#stdout,
          stderr: this.#stderr + String(error),
          timedOut: this.#timedOut,
        });
      });
    });
    // A stalled reader must still see the end of the stream.
    child.on("exit", () => {
      child.stdout.resume();
    });
    t.after(() => {
      if (!this.#exited) {
        child.kill("SIGKILL");
      }
    });
  }

  /** pid is the process ID of the child. */
  get pid(): number | undefined {
    return this.#child.pid;
  }

  /** stdout is what the program has written to stdout so far. */
  get stdout(): string {
    return this.#stdout;
  }

  /** stderr is what the program has written to stderr so far. */
  get stderr(): string {
    return this.#stderr;
  }

  /**
   * closeStdoutAfterFirstData closes the read end of the program's stdout as
   * soon as the first chunk arrived, as `head` does when it has read enough:
   * the program's next write fails with EPIPE. What arrived stays in stdout.
   */
  closeStdoutAfterFirstData(): void {
    this.#child.stdout?.once("data", () => {
      this.#child.stdout?.destroy();
    });
  }

  /** closeStdout closes the read end of the program's stdout at once. */
  closeStdout(): void {
    this.#child.stdout?.destroy();
  }

  /** closeStderr closes the read end of the program's stderr. */
  closeStderr(): void {
    this.#child.stderr?.destroy();
  }

  /**
   * stallStdoutAfterFirstData stops reading the program's stdout after the
   * first chunk, so that the pipe fills up and the program's writes wait for
   * a reader. Reading goes on by itself when the program has ended, so that
   * `result` still settles.
   */
  stallStdoutAfterFirstData(): void {
    this.#child.stdout?.once("data", () => {
      this.#child.stdout?.pause();
    });
  }

  /** signal sends a signal to the program now. */
  signal(signal: NodeJS.Signals): void {
    this.#child.kill(signal);
  }

  /**
   * waitFor resolves once cond is true. It rejects, naming what the test
   * waited for and the stderr so far, when the program ends first or the
   * bound passes.
   */
  async waitFor(
    cond: () => boolean,
    what: string,
    boundMs = 60_000,
  ): Promise<void> {
    const until = Date.now() + boundMs;
    while (!cond()) {
      if (this.#exited || Date.now() > until) {
        const how = this.#exited ? "the program ended" : "too late";
        throw new Error(
          `waiting for ${what}: ${how}; stderr so far: ${this.#stderr}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /** signalWhen waits like waitFor, then sends the signal. */
  async signalWhen(
    signal: NodeJS.Signals,
    cond: () => boolean,
    what: string,
    boundMs?: number,
  ): Promise<void> {
    await this.waitFor(cond, what, boundMs);
    this.signal(signal);
  }
}

/** startProgram starts the program; it is killed when the test ends. */
export function startProgram(t: TestContext, options: ProgramOptions): Program {
  return new Program(t, options);
}

/**
 * containerStarted says whether the record of the stand-in shows that the Run
 * started the container whose name ends in `-<suffix>`, as the container of
 * a Check is named after the Check.
 */
export function containerStarted(
  docker: StandInDocker,
  suffix: string,
): boolean {
  return docker
    .calls()
    .some(
      (c) => c[0] === "start" && (c[c.length - 1] ?? "").endsWith(`-${suffix}`),
    );
}
