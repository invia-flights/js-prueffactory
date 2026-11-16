// The stand-in `docker` for fast tests: an executable named docker in a
// temporary folder that answers every call a Run makes from a scenario the
// test states, keeps the containers, networks and volumes the Run creates, and
// records every call. It never talks to a daemon.
//
// A test puts `dir` on the PATH it hands to `main` and asserts on the Report,
// the exit code and the record:
//
//   const docker = standInDocker(t, {
//     containers: [{ match: { image: "gitleaks" }, exit: 2, stderr: "boom" }],
//   });
//   const r = await runMain(args, { env: { PATH: docker.dir, ... } });
//   assert.deepEqual(docker.left().networks, []);
//
// A scenario is checked in this order: `calls` (an answer for one call,
// matched on its arguments), `containers` (an answer for a container the Run
// creates, matched when it is created), the default answers (every tool runs
// and finds nothing) and `fallback` for any other container. A call that none
// covers exits non-zero and says which call it was, and the test fails in its
// cleanup unless it took the call with takeUnexpected().
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { tempDir } from "./fs.testutil.ts";

/** Answer is what one call or one container gives back. */
export interface Answer {
  /** exit is the exit code of the call or of the container's process. Default 0. */
  readonly exit?: number;
  readonly stdout?: string | Uint8Array;
  readonly stderr?: string | Uint8Array;
  /** delayMs waits before the answer, in milliseconds. */
  readonly delayMs?: number;
  /**
   * gate is the path of a file: the call or the container waits for that file
   * to exist (after its delay) and goes on when the test creates it. It lets
   * a test hold a container until another Run has reached a point, without a
   * guess of how long that takes.
   */
  readonly gate?: string;
  /**
   * hang never answers: a container runs until the Run stops or removes it.
   * Its stdout and stderr are written first, as a container that hangs after
   * some output.
   */
  readonly hang?: boolean;
  /**
   * lostAttach makes the attach of `docker start --attach` end early, as on a
   * lost connection to a remote daemon: the CLI prints the stdout and stderr
   * of the answer (the part of the output that got through), then fails with
   * "error during connect" and exit code 1, while the container goes on.
   * stillRunning is for how many `docker inspect` calls the container still
   * reports Running; after them it has exited with the answer's exit code.
   * "forever" is a container that never ends until it is stopped or removed.
   */
  readonly lostAttach?: { readonly stillRunning: number | "forever" };
  /**
   * printsEndMarker makes a container that hangs print, after its stdout and
   * stderr, the end marker the Run put into its environment
   * (JSPF_END_MARKER) on stderr: a test process whose reporter ended the run
   * and which then keeps running, so that the Run stops it after its grace
   * period. It is used together with hang.
   */
  readonly printsEndMarker?: boolean;
  /** oomKilled sets OOMKilled in the container's state. */
  readonly oomKilled?: boolean;
  /**
   * fills makes a container that ends with exit 0 leave the volumes it mounts
   * for writing filled, as an install does. A volume stays filled.
   */
  readonly fills?: boolean;
  /**
   * filledOnly makes the container exit 0 when every volume it mounts is
   * filled and with the answer's exit code otherwise, as the probe of the
   * toolset volume does. Without a mounted volume it never exits 0.
   */
  readonly filledOnly?: boolean;
  /**
   * files are what `docker cp CONTAINER:PATH -` copies out of the container:
   * the absolute path in the container and the bytes.
   */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
}

/**
 * Match selects containers when they are created. Every field that is set
 * must match; a field that is not set matches anything. The strings are
 * literal parts of the `docker create` arguments, in this order: the name,
 * a label, the image, then the command. The text of cmd is matched against
 * the arguments after the container's options joined by spaces.
 */
export interface Match {
  /** name is the suffix of the container's name, after jspf-<run id>-. */
  readonly name?: string;
  /** label is a `key=value` label of the container. */
  readonly label?: string;
  /**
   * mount is the end of a `--volume` argument, for example `/jspf-lint:ro`
   * for the container that only copies a file out of that folder. It sits
   * between the label and the image.
   */
  readonly mount?: string;
  /** image is a part of the image reference, for example "gitleaks". */
  readonly image?: string;
  /** cmd is a part of the arguments after the image, joined by spaces. */
  readonly cmd?: string;
}

/** ContainerAnswer answers the container a Run creates when it matches. */
export interface ContainerAnswer extends Answer {
  readonly match?: Match;
}

/**
 * CallAnswer answers every call whose arguments, joined by spaces, fit the
 * shell pattern in match, where * stands for any text. It is for one call
 * that fails or hangs, and for the listings of the sweep.
 */
export interface CallAnswer extends Answer {
  readonly match: string;
  /**
   * slow makes the answer only a delay: the call waits for delayMs and then
   * is answered as if no call answer matched it, so that it still changes
   * what exists. The other fields of the answer are not used.
   */
  readonly slow?: boolean;
  /**
   * times limits the answer to the first N calls that match: a call that
   * fails once and then works. Later matching calls go on to the next answer
   * or to the default.
   */
  readonly times?: number;
}

/** Daemon is what the daemon reports about itself. */
export interface Daemon {
  readonly serverVersion?: string;
  readonly apiVersion?: string;
  readonly minApiVersion?: string;
  readonly cpus?: number;
  readonly memoryBytes?: number;
  readonly os?: string;
  readonly arch?: string;
}

/** Scenario is what a test states; everything it leaves out has a default. */
export interface Scenario {
  readonly daemon?: Daemon;
  /**
   * images lists the images that exist. Without it every image exists. A pull
   * of an image makes it exist.
   */
  readonly images?: readonly string[];
  readonly calls?: readonly CallAnswer[];
  readonly containers?: readonly ContainerAnswer[];
  /**
   * fallback answers a container that no answer matches. The default is exit 0
   * and no output. null makes such a container an uncovered call.
   */
  readonly fallback?: Answer | null;
}

/** Resources are the names of containers, networks and volumes. */
export interface Resources {
  readonly containers: string[];
  readonly networks: string[];
  readonly volumes: string[];
}

/** sharedCacheVolume is a volume that outlives a Run by design. */
export const sharedCacheVolume = /^jspf-(cache|toolset)-/;

/**
 * defaultContainers are the answers of the default scenario: every tool runs
 * and finds nothing. A test's own answers come first and win.
 */
const defaultContainers: readonly ContainerAnswer[] = [
  // The network isolation probe: on the internal network the outbound
  // connection is blocked and a lookup gets no answer, and the control on the
  // default bridge connects.
  { match: { cmd: "nc -l" }, stdout: "BLOCKED\nDNS_FAILED\n" },
  { match: { name: "isolation-control" }, stdout: "CONNECTED\n" },
  { match: { cmd: "npm --version" }, stdout: "10.9.2\n" },
  {
    match: { cmd: "/jspf/syntax-parse.js" },
    // The lines of the syntax.parse helper: it checked no file.
    stdout: '{"node_version":"v24.0.0"}\n{"done":true}\n',
  },
  {
    match: { cmd: "/jspf/eslint-run.js" },
    stdout: JSON.stringify({
      version: "10.14.0",
      exit_code: 0,
      command: [],
      config: {},
      groups: {},
      results: [],
      dropped_messages: 0,
      measures: [],
      measures_dropped: 0,
      measures_unreadable: 0,
    }),
  },
  {
    match: { cmd: "/jspf/clones.js" },
    stdout: '{"version":"4.0.0","groups":[]}',
  },
  {
    match: { image: "njsscan", cmd: "--json /code" },
    stdout:
      '{"errors":[],"njsscan_version":"0.4.3","nodejs":{},"templates":{}}',
  },
  // semgrep runs in the njsscan image.
  {
    match: { image: "njsscan", cmd: "scan --config" },
    stdout: '{"results":[],"errors":[]}',
  },
  { match: { cmd: "npm ls --all --json" }, stdout: '{"name":"demo"}' },
  { match: { cmd: "knip.js" }, stdout: '{"issues":[]}' },
  // ESLint of lint.existing writes its result to a file in the tool's own
  // folder; the container that copies it out finds an empty list. ESLint of
  // lint.typed prints its result on stdout.
  { match: { cmd: "eslint.js --output-file" } },
  { match: { cmd: "eslint.js" }, stdout: "[]" },
  {
    match: { mount: "/jspf-lint:ro" },
    files: { "/jspf-lint/eslint.json": "[]" },
  },
  {
    match: { cmd: "type-coverage" },
    stdout: '{"succeeded":true,"correctCount":0,"totalCount":0}',
  },
  {
    match: { cmd: "/jspf/depcruise.js" },
    stdout:
      '{"version":"16.0.0","total_cruised":0,"violations":[],"unresolved":[],"edges":{}}',
  },
  {
    match: { cmd: "npm sbom" },
    stdout: '{"bomFormat":"CycloneDX","specVersion":"1.5","components":[]}',
  },
];

const script = readFileSync(
  new URL("docker-stand-in.sh", import.meta.url),
  "utf8",
);

/** glob escapes the characters that a shell pattern reads as its own. */
function glob(s: string): string {
  return s.replace(/[\\*?[\]]/g, "\\$&");
}

function matchPattern(m: Match | undefined): string {
  const parts: string[] = [];
  if (m?.name !== undefined) {
    parts.push(`--name jspf-*-${glob(m.name)} `);
  }
  if (m?.label !== undefined) {
    parts.push(`--label ${glob(m.label)} `);
  }
  if (m?.mount !== undefined) {
    parts.push(`--volume *${glob(m.mount)}`);
  }
  if (m?.image !== undefined) {
    parts.push(glob(m.image));
  }
  if (m?.cmd !== undefined) {
    parts.push(glob(m.cmd));
  }
  return `*${parts.join("*")}*`;
}

function writeAnswer(dir: string, a: Answer, pattern: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "match"), pattern + "\n");
  writeFileSync(join(dir, "exit"), String(a.exit ?? 0) + "\n");
  if (a.stdout !== undefined && a.stdout.length > 0) {
    writeFileSync(join(dir, "stdout"), a.stdout);
  }
  if (a.stderr !== undefined && a.stderr.length > 0) {
    writeFileSync(join(dir, "stderr"), a.stderr);
  }
  if (a.delayMs !== undefined) {
    writeFileSync(join(dir, "delay"), String(a.delayMs / 1000) + "\n");
  }
  if (a.gate !== undefined) {
    writeFileSync(join(dir, "gate"), a.gate + "\n");
  }
  if (a.hang === true) {
    writeFileSync(join(dir, "hang"), "");
  }
  if (a.lostAttach !== undefined) {
    writeFileSync(join(dir, "lost"), String(a.lostAttach.stillRunning) + "\n");
  }
  if (a.printsEndMarker === true) {
    writeFileSync(join(dir, "prints-end-marker"), "");
  }
  if (a.oomKilled === true) {
    writeFileSync(join(dir, "oom"), "");
  }
  if (a.fills === true) {
    writeFileSync(join(dir, "fills"), "");
  }
  if (a.filledOnly === true) {
    writeFileSync(join(dir, "filled-only"), "");
  }
  for (const [path, bytes] of Object.entries(a.files ?? {})) {
    const file = join(dir, "files", path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, bytes);
  }
}

const pad = (i: number): string => String(i).padStart(4, "0");

/** StandInDocker is a written stand-in and its record. */
export class StandInDocker {
  /** dir is the folder with the executable `docker`; put it on the PATH. */
  readonly dir: string;
  /** exe is the path of the executable. */
  readonly exe: string;
  readonly #state: string;

  constructor(root: string, scenario: Scenario = {}) {
    this.dir = join(root, "bin");
    this.exe = join(this.dir, "docker");
    const data = join(root, "data");
    const scen = join(data, "scenario");
    this.#state = join(data, "state");
    mkdirSync(this.dir, { recursive: true });
    for (const d of ["c", "n", "v"]) {
      mkdirSync(join(this.#state, d), { recursive: true });
    }
    writeFileSync(join(this.#state, "calls"), "");
    writeFileSync(join(this.#state, "unexpected"), "");
    mkdirSync(scen, { recursive: true });

    const daemon = scenario.daemon ?? {};
    writeFileSync(
      join(scen, "info.json"),
      JSON.stringify({
        ServerVersion: daemon.serverVersion ?? "29.4.0",
        NCPU: daemon.cpus ?? 8,
        MemTotal: daemon.memoryBytes ?? 17179869184,
        OSType: daemon.os ?? "linux",
        Architecture: daemon.arch ?? "aarch64",
      }) + "\n",
    );
    writeFileSync(
      join(scen, "version.json"),
      JSON.stringify({
        Version: daemon.serverVersion ?? "29.4.0",
        ApiVersion: daemon.apiVersion ?? "1.56",
        MinAPIVersion: daemon.minApiVersion ?? "1.44",
      }) + "\n",
    );
    if (scenario.images === undefined) {
      writeFileSync(join(scen, "all-images"), "");
    } else {
      writeFileSync(
        join(this.#state, "images"),
        scenario.images.map((i) => i + "\n").join(""),
      );
    }
    (scenario.calls ?? []).forEach((c, i) => {
      writeAnswer(join(scen, "calls", pad(i)), c, c.match);
      if (c.slow === true) {
        writeFileSync(join(scen, "calls", pad(i), "slow"), "");
      }
      if (c.times !== undefined) {
        writeFileSync(
          join(scen, "calls", pad(i), "times"),
          `${String(c.times)}\n`,
        );
      }
    });
    const containers: ContainerAnswer[] = [
      ...(scenario.containers ?? []),
      ...defaultContainers,
    ];
    if (scenario.fallback !== null) {
      containers.push({ ...scenario.fallback });
    }
    containers.forEach((c, i) => {
      writeAnswer(join(scen, "containers", pad(i)), c, matchPattern(c.match));
    });

    writeFileSync(
      this.exe,
      script
        .replaceAll("__DIR__", data)
        .replaceAll("__US__", "\x1f")
        .replaceAll("__RS__", "\x1e"),
      { mode: 0o755 },
    );
  }

  /**
   * plant makes a container, network or volume exist as a Run of an earlier
   * time left it, with the labels the test states. It is not a call: the
   * record does not show it.
   */
  plant(
    kind: "container" | "network" | "volume",
    name: string,
    labels: Readonly<Record<string, string>>,
  ): void {
    const dir = join(this.#state, kind.slice(0, 1), name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "labels"),
      Object.entries(labels)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    );
  }

  /** calls returns every call so far as its argument list, in order. */
  calls(): string[][] {
    return readRecords(join(this.#state, "calls"));
  }

  /**
   * cliEnvironment returns the variables that the docker CLI was started
   * with, as the stand-in's first call saw them, or undefined when no call
   * was made.
   */
  cliEnvironment(): Map<string, string> | undefined {
    const file = join(this.#state, "env");
    if (!existsSync(file)) {
      return undefined;
    }
    const out = new Map<string, string>();
    for (const entry of readFileSync(file, "utf8").split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) {
        out.set(entry.slice(0, eq), entry.slice(eq + 1));
      }
    }
    return out;
  }

  /**
   * copiedArchives returns the raw bytes of every archive that the Run
   * copied into a container, for a test that looks for a value anywhere in
   * what was copied.
   */
  copiedArchives(): Buffer[] {
    return readdirSync(this.#state)
      .filter((f) => f.startsWith("in-") && f.endsWith(".tar"))
      .sort()
      .map((f) => readFileSync(join(this.#state, f)));
  }

  /** lines returns every call so far as its arguments joined by spaces. */
  lines(): string[] {
    return this.calls().map((c) => c.join(" "));
  }

  /**
   * copiedIn returns the text of the file `path` (absolute, in the container)
   * that the Run copied into each container whose name contains `part`,
   * keyed by the container's name. A container that got no such file is not
   * in the result. A Run copies the files of a container in one call, so the
   * first archive of a container is the one that is read.
   */
  copiedIn(part: string, path: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const f of readdirSync(this.#state).sort()) {
      if (!f.startsWith("in-") || !f.endsWith(".tar")) {
        continue;
      }
      const name = f.slice(3, -4);
      if (!name.includes(part)) {
        continue;
      }
      const r = spawnSync(
        "tar",
        ["-x", "-O", "-f", join(this.#state, f), path.slice(1)],
        { encoding: "utf8" },
      );
      if (r.status === 0 && r.stdout !== "") {
        out.set(name, r.stdout);
      }
    }
    return out;
  }

  /** createCall is the first `docker create` call, as its joined arguments. */
  createCall(): string {
    const c = this.lines().find((l) => l.startsWith("create "));
    if (c === undefined) {
      throw new Error(`no create call in ${JSON.stringify(this.lines())}`);
    }
    return c;
  }

  /** unexpected returns the calls that no answer covered. */
  unexpected(): string[][] {
    return readRecords(join(this.#state, "unexpected"));
  }

  /**
   * takeUnexpected returns the calls that no answer covered and forgets them,
   * for a test that made one on purpose.
   */
  takeUnexpected(): string[][] {
    const calls = this.unexpected();
    writeFileSync(join(this.#state, "unexpected"), "");
    return calls;
  }

  /** assertCovered fails when a call had no answer, naming the call. */
  assertCovered(): void {
    const calls = this.unexpected().map((c) => "docker " + c.join(" "));
    assert.deepEqual(calls, [], "the stand-in docker had no answer for a call");
  }

  /**
   * created returns the containers, networks and volumes the calls created,
   * by name, in call order.
   */
  created(): Resources {
    const out: Resources = { containers: [], networks: [], volumes: [] };
    for (const c of this.calls()) {
      const last = c[c.length - 1] ?? "";
      if (c[0] === "create") {
        out.containers.push(c[c.indexOf("--name") + 1] ?? "");
      } else if (c[0] === "network" && c[1] === "create") {
        out.networks.push(last);
      } else if (c[0] === "volume" && c[1] === "create") {
        out.volumes.push(last);
      }
    }
    return out;
  }

  /** left returns what still exists: created and not removed. */
  left(): Resources {
    const names = (kind: string): string[] =>
      readdirSync(join(this.#state, kind)).sort();
    return {
      containers: names("c"),
      networks: names("n"),
      volumes: names("v"),
    };
  }

  /** removed returns what the calls created and the Run has removed since. */
  removed(): Resources {
    const created = this.created();
    const left = this.left();
    const gone = (made: string[], still: string[]): string[] =>
      made.filter((n) => !still.includes(n));
    return {
      containers: gone(created.containers, left.containers),
      networks: gone(created.networks, left.networks),
      volumes: gone(created.volumes, left.volumes),
    };
  }

  /**
   * assertNothingLeft fails when a container, a network or a volume of the Run
   * still exists, apart from the shared cache volumes.
   */
  assertNothingLeft(): void {
    const left = this.left();
    assert.deepEqual(
      {
        containers: left.containers,
        networks: left.networks,
        volumes: left.volumes.filter((v) => !sharedCacheVolume.test(v)),
      },
      { containers: [], networks: [], volumes: [] },
      "the Run left resources behind",
    );
  }
}

function readRecords(file: string): string[][] {
  return readFileSync(file, "utf8")
    .split("\x1e")
    .filter((c) => c !== "")
    .map((c) => c.split("\x1f").slice(0, -1));
}

/**
 * standInDocker writes a stand-in docker for the scenario into a temporary
 * folder that goes when the test ends. The test fails in its cleanup when the
 * Run made a call that no answer covered, unless the test took it.
 */
export function standInDocker(
  t: TestContext,
  scenario: Scenario = {},
): StandInDocker {
  // Cleanups run in the order they are registered: the check must run before
  // the folder with the record goes.
  const made: { d?: StandInDocker } = {};
  t.after(() => {
    made.d?.assertCovered();
  });
  made.d = new StandInDocker(tempDir(t, "jspf-stand-in-"), scenario);
  return made.d;
}
