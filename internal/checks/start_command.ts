// The one parser for the commands that start a package (spec checks-find-what-
// they-say, ticket 12, finding Q7). A start command comes from the `start`
// script of package.json or from a deployment file: the `CMD` and
// `ENTRYPOINT` of a Dockerfile and the `command` and `args` of a Helm values
// file or a Kubernetes manifest. The parser finds the files the command runs
// with Node. Nothing is run.
//
// It skips environment assignments and the wrappers `exec`, `tini`,
// `dumb-init`, `cross-env`, `dotenv`, `nodemon` and `pm2-runtime`, with their
// `--` (`pm2 start` counts as `pm2-runtime start`). A JSON or YAML file that `pm2-runtime start` names is read through
// `processFile`: each app of it is a command of its own. It opens `sh -c`, `bash -c` and the steps of a chain (`&&`, `||`, `;`,
// `|`) and reads every `node`, `npm start` and `npm run <script>` step. A
// token counts as the entry file only when `resolve` finds a file of the
// project for it: the parser never falls back to a token that does not
// resolve, and says so with `unresolved`.
//
// Hostile input (a command of 10,000 tokens, `sh -c` nested a thousand deep,
// an unterminated quote, scripts that call each other in a ring): the text is
// walked once with an index, nesting stops at maxStartNesting, a script is
// followed once per command, and a command is cut after maxStartSteps steps.
// Nothing recurses on depth the project controls.
import { base, clean } from "../gocompat/path.ts";
import { envAssignment } from "./quality_unused_mocha.ts";

/** maxStartNesting is how many `sh -c` strings may sit inside each other. */
export const maxStartNesting = 8;

/** maxStartWrappers is how many wrappers (`exec`, `tini`, ...) may stand in front of each other in one step. */
export const maxStartWrappers = 8;

/** maxStartProcessFiles is how many different pm2 files one start command may expand, so that a file that names thousands of others is not read thousands of times. */
export const maxStartProcessFiles = 16;

/** maxStartSteps is how many steps of one start command the parser looks at, the steps of the scripts it follows included. */
export const maxStartSteps = 2000;

/** StartContext is what the parser needs of the package around a command. */
export interface StartContext {
  /** scripts are the string scripts of the package's package.json, which `npm run` follows. */
  scripts: ReadonlyMap<string, string>;
  /**
   * resolve is the file of the project that a token names as the main file of
   * Node, or "" when there is none.
   */
  resolve: (token: string) => string;
  /**
   * processFile is what the apps of the pm2 file that a token names run, as
   * the words of one command each, or null when the file cannot be read or
   * holds no app. Without it a pm2 file is not read.
   */
  processFile?: (token: string) => readonly (readonly string[])[] | null;
}

/** UnresolvedStart is a start command that did not resolve, with where it stands. */
export interface UnresolvedStart {
  /** source is the project-relative path of the file that holds the command. */
  source: string;
  /** line is the line of the command in that file, counted from 1. */
  line: number;
  /** command is the command as the file writes it. */
  command: string;
}

/** StartResult is what one start command runs. */
export interface StartResult {
  /** files are the files the command starts, each once, in the order of the command. */
  files: string[];
  /**
   * unresolved says that the command runs Node or npm and some part of it
   * does not end in a file of the project: a token that resolves to none, an
   * npm script that starts no file, a working directory the parser cannot
   * follow, an unterminated quote, or a command cut at a limit.
   */
  unresolved: boolean;
}

/**
 * nodeOptionsWithValue are the Node options that take their value as the
 * next word, so that the word is not read as the file. It is the one table of
 * the entry-point parser: the more complete of the two that existed (Q7),
 * with the options of the finding.
 */
const nodeOptionsWithValue = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--env-file-if-exists",
  "-C",
  "--conditions",
  "--input-type",
  "--title",
  "--inspect-port",
  "--debug-port",
  "--redirect-warnings",
  "--watch-path",
  "--disable-warning",
  "--max-http-header-size",
  "--max-old-space-size",
  "--max-semi-space-size",
  "--stack-size",
  "--stack-trace-limit",
  "--unhandled-rejections",
  "--dns-result-order",
  "--openssl-config",
  "--icu-data-dir",
  "--tls-cipher-list",
  "--heapsnapshot-signal",
  "--diagnostic-dir",
  "--report-dir",
  "--report-directory",
  "--report-filename",
  "--report-signal",
  "--cpu-prof-dir",
  "--cpu-prof-name",
  "--cpu-prof-interval",
  "--heap-prof-dir",
  "--heap-prof-name",
  "--heap-prof-interval",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--secure-heap",
  "--secure-heap-min",
  "--experimental-default-type",
  "--experimental-sea-config",
  "--experimental-specifier-resolution",
  "--es-module-specifier-resolution",
  "--experimental-policy",
  "--policy-integrity",
  "--v8-pool-size",
  "--network-family-autoselection-attempt-timeout",
  "--localstorage-file",
  "--allow-fs-read",
  "--allow-fs-write",
  "--snapshot-blob",
  "--experimental-config-file",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-concurrency",
  "--test-timeout",
  "--test-shard",
  "--test-isolation",
  "--test-coverage-include",
  "--test-coverage-exclude",
  "--test-coverage-branches",
  "--test-coverage-functions",
  "--test-coverage-lines",
]);

/** nodeOptionsWithoutFile are the Node options after which Node runs no file of the project: inline code, a syntax check, the REPL, the test runner, the version. */
const nodeOptionsWithoutFile = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-i",
  "--interactive",
  "-c",
  "--check",
  "--test",
  "-v",
  "--version",
  "-h",
  "--help",
]);

/** Wrapper is a program that starts the command after its options. */
interface Wrapper {
  /** valueOptions are its options that take the next word. */
  valueOptions: ReadonlySet<string>;
}

/** wrappers are the programs the parser looks through. */
const wrappers = new Map<string, Wrapper>([
  ["exec", { valueOptions: new Set(["-a"]) }],
  ["tini", { valueOptions: new Set(["-p", "-e"]) }],
  ["dumb-init", { valueOptions: new Set(["-r", "--rewrite"]) }],
  ["cross-env", { valueOptions: new Set() }],
  ["dotenv", { valueOptions: new Set(["-e", "-v", "-p", "-c"]) }],
]);

/** nodemonValueOptions are the options of nodemon that take the next word. */
const nodemonValueOptions = new Set([
  "-w",
  "--watch",
  "-i",
  "--ignore",
  "-e",
  "--ext",
  "-x",
  "--exec",
  "-d",
  "--delay",
  "-c",
  "--config",
  "-s",
  "--signal",
  "--cwd",
]);

/** pm2ValueOptions are the options of pm2-runtime that take the next word. */
const pm2ValueOptions = new Set([
  "-i",
  "--instances",
  "-n",
  "--name",
  "--node-args",
  "--max-memory-restart",
  "-e",
  "--error",
  "-o",
  "--output",
  "--env",
  "--cwd",
  "--interpreter",
  "--interpreter-args",
  "--args",
  "--log-date-format",
]);

/** shells are the shells whose `-c` string the parser reads. */
const shells = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh"]);

/** changesDirectory are the commands that change the working directory of the steps after them. */
const changesDirectory = new Set(["cd", "pushd", "popd"]);

/** ShellText is a shell string split into the words of its steps. */
export interface ShellText {
  steps: string[][];
  /** broken says that a quote was not closed: a shell would not run the text. */
  broken: boolean;
}

/**
 * splitShell splits shell text into the words of its steps. A step ends at
 * `&&`, `||`, `;`, `|`, `&`, a line break or a parenthesis. Quotes and
 * backslashes group and escape as in a POSIX shell; a `#` at the start of a
 * word begins a comment. Expansions are not made: a word with `$` or a
 * backtick stays as it was written, and so never resolves to a file. The text
 * is walked once.
 */
export function splitShell(text: string): ShellText {
  const steps: string[][] = [];
  let words: string[] = [];
  let cur = "";
  let inWord = false;
  const flush = (): void => {
    if (inWord) {
      words.push(cur);
      cur = "";
      inWord = false;
    }
  };
  const endStep = (): void => {
    flush();
    if (words.length > 0) {
      steps.push(words);
      words = [];
    }
  };
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text.charAt(i);
    if (c === " " || c === "\t") {
      flush();
    } else if (
      c === "\n" ||
      c === "\r" ||
      c === ";" ||
      c === "|" ||
      c === "&" ||
      c === "(" ||
      c === ")"
    ) {
      endStep();
    } else if (c === "#" && !inWord) {
      const nl = text.indexOf("\n", i);
      if (nl < 0) {
        break;
      }
      i = nl - 1;
    } else if (c === "\\") {
      if (i + 1 < n) {
        i++;
        if (text.charAt(i) === "\n") {
          // A line continuation joins nothing.
          continue;
        }
        cur += text.charAt(i);
      }
      inWord = true;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) {
        return { steps, broken: true };
      }
      cur += text.slice(i + 1, end);
      i = end;
      inWord = true;
    } else if (c === '"') {
      let closed = false;
      for (i++; i < n; i++) {
        const d = text.charAt(i);
        if (d === '"') {
          closed = true;
          break;
        }
        if (d === "\\" && i + 1 < n) {
          const e = text.charAt(i + 1);
          if (e === '"' || e === "\\" || e === "$" || e === "`") {
            i++;
            cur += e;
            continue;
          }
        }
        cur += d;
      }
      if (!closed) {
        return { steps, broken: true };
      }
      inWord = true;
    } else {
      cur += c;
      inWord = true;
    }
  }
  endStep();
  return { steps, broken: false };
}

/** withoutEnvAssignments drops the `NAME=value` words that come in front of a command. */
export function withoutEnvAssignments(words: readonly string[]): string[] {
  let i = 0;
  while (i < words.length && envAssignment.test(words[i] ?? "")) {
    i++;
  }
  return words.slice(i);
}

/**
 * nodeEntryToken returns the word that Node takes as its main file in
 * `node [options] <file> [arguments]` (words[0] is node), or null when Node
 * runs no file of the project: inline code, a syntax check, the test runner or
 * no file at all. An option that takes a value takes the next word.
 */
export function nodeEntryToken(words: readonly string[]): string | null {
  for (let i = 1; i < words.length; i++) {
    const w = words[i] ?? "";
    if (w === "--") {
      return words[i + 1] ?? null;
    }
    if (nodeOptionsWithValue.has(w)) {
      i++;
      continue;
    }
    if (nodeOptionsWithoutFile.has(w)) {
      return null;
    }
    if (w.startsWith("-")) {
      continue;
    }
    return w;
  }
  return null;
}

/**
 * npmRunScript returns the script that the words of an npm command run:
 * `run <script>`, `run-script <script>` or `start`. npm may be given with its
 * folder. It returns "" for any other command, also for an npm command with
 * options before the script.
 */
export function npmRunScript(words: readonly string[]): string {
  const first = words[0];
  if (first === undefined || base(first) !== "npm") {
    return "";
  }
  const a0 = words[1];
  const a1 = words[2];
  if (a0 === "start") {
    return "start";
  }
  if (
    a1 !== undefined &&
    (a0 === "run" || a0 === "run-script") &&
    !a1.startsWith("-")
  ) {
    return a1;
  }
  return "";
}

/** skipEnvironment returns the index of the first word from `from` on that is no `NAME=value` assignment. */
function skipEnvironment(words: readonly string[], from: number): number {
  let i = from;
  while (i < words.length && envAssignment.test(words[i] ?? "")) {
    i++;
  }
  return i;
}

/** skipOptions returns the index of the first word from `from` on that is no option; an option of `valueOptions` takes the next word, and `--` ends the options. */
function skipOptions(
  words: readonly string[],
  from: number,
  valueOptions: ReadonlySet<string>,
): number {
  let i = from;
  while (i < words.length) {
    const w = words[i] ?? "";
    if (w === "--") {
      return i + 1;
    }
    if (!w.startsWith("-") || w === "-") {
      break;
    }
    i += valueOptions.has(w) ? 2 : 1;
  }
  return i;
}

/** Job is steps of a shell string that the parser still has to read. */
interface Job {
  steps: string[][];
  /** nesting is how many `sh -c` strings this one sits in. */
  nesting: number;
}

/** State is what the parser keeps while it reads one start command. */
interface State {
  ctx: StartContext;
  files: string[];
  seen: Set<string>;
  failed: boolean;
  sawNpm: boolean;
  /** followed are the scripts already read, so a ring and a repeated script are read once. */
  followed: Set<string>;
  /** processFiles are the pm2 files already expanded in this command, as cleaned: a file is expanded once, so a file that names itself or a ring of files ends. */
  processFiles: Set<string>;
  budget: number;
  queue: Job[];
}

/**
 * parseStartCommand reads the words of one command: a Dockerfile's exec form,
 * the `command` of a manifest.
 */
export function parseStartCommand(
  words: readonly string[],
  ctx: StartContext,
): StartResult {
  return run([{ steps: [[...words]], nesting: 0 }], ctx, new Set());
}

/**
 * parseStartScript reads shell text: the start script of package.json, a
 * shell-form `CMD`. name is the script the text belongs to, if any, so that
 * `npm start` inside the start script is not followed again.
 */
export function parseStartScript(
  text: string,
  ctx: StartContext,
  name = "",
): StartResult {
  const split = splitShell(text);
  if (split.broken) {
    return { files: [], unresolved: true };
  }
  const followed = new Set<string>();
  if (name !== "") {
    followed.add(name);
  }
  return run([{ steps: split.steps, nesting: 0 }], ctx, followed);
}

function run(
  queue: Job[],
  ctx: StartContext,
  followed: Set<string>,
): StartResult {
  const st: State = {
    ctx,
    files: [],
    seen: new Set(),
    failed: false,
    sawNpm: false,
    followed,
    processFiles: new Set(),
    budget: maxStartSteps,
    queue,
  };
  // Jobs are read in the order they were found, so the files come in the order of the command.
  // The queue grows while it is walked: a for-of reads the jobs that are added.
  for (const job of st.queue) {
    if (!readJob(st, job)) {
      break;
    }
  }
  return {
    files: st.files,
    unresolved: st.failed || (st.sawNpm && st.files.length === 0),
  };
}

/** readJob reads the steps of one shell string. It returns false when the command was cut. */
function readJob(st: State, job: Job): boolean {
  for (const step of job.steps) {
    if (st.budget-- <= 0) {
      st.failed = true;
      return false;
    }
    const words = withoutEnvAssignments(step);
    const first = words[0];
    if (first !== undefined && changesDirectory.has(base(first))) {
      // The steps after a `cd` run in a folder the parser does not follow;
      // the files that the steps before it started stay.
      st.failed = true;
      return true;
    }
    readStep(st, words, job.nesting);
  }
  return true;
}

/** readStep reads the words of one command: looks through wrappers, opens a shell, and reads node and npm. */
function readStep(st: State, input: readonly string[], nesting: number): void {
  // The words are walked with an index and sliced once, after the last
  // wrapper: a slice per wrapper would be quadratic in the number of words.
  let at = skipEnvironment(input, 0);
  for (let layers = 0; ; layers++) {
    const wrapper = wrappers.get(base(input[at] ?? ""));
    if (wrapper === undefined) {
      break;
    }
    if (layers >= maxStartWrappers) {
      st.failed = true;
      return;
    }
    at = skipEnvironment(
      input,
      skipOptions(input, at + 1, wrapper.valueOptions),
    );
  }
  const words = input.slice(at);
  const first = words[0];
  if (first === undefined) {
    return;
  }
  const name = base(first);
  if (name === "node" || name === "nodejs") {
    readNode(st, words, nesting);
  } else if (name === "npm") {
    const script = npmRunScript(words);
    if (script !== "") {
      readScript(st, script, nesting);
    }
  } else if (name === "nodemon") {
    const at = skipOptions(words, 1, nodemonValueOptions);
    const token = words[at];
    if (token !== undefined) {
      entry(st, token);
    }
  } else if (name === "pm2-runtime" || name === "pm2") {
    readPm2(st, words, nesting, name === "pm2");
  } else if (shells.has(name)) {
    readShell(st, words, nesting);
  }
}

function readNode(st: State, words: readonly string[], nesting: number): void {
  const runIndex = words.indexOf("--run");
  if (
    runIndex > 0 &&
    words.slice(1, runIndex).every((w) => w.startsWith("-"))
  ) {
    // `node --run <script>` runs a script of package.json, like npm run.
    const script = words[runIndex + 1];
    if (script !== undefined) {
      readScript(st, script, nesting);
    }
    return;
  }
  const token = nodeEntryToken(words);
  if (token !== null) {
    entry(st, token);
  }
}

/**
 * readPm2 reads `pm2-runtime [start] <file>` and `pm2 start <file>`. The
 * other commands of `pm2` (logs, stop, list) start nothing.
 */
function readPm2(
  st: State,
  words: readonly string[],
  nesting: number,
  needsStart: boolean,
): void {
  let at = skipOptions(words, 1, pm2ValueOptions);
  if (words[at] === "start") {
    at = skipOptions(words, at + 1, pm2ValueOptions);
  } else if (needsStart) {
    return;
  }
  const token = words[at];
  if (token === undefined) {
    return;
  }
  if (/\.config\.[cm]?js$/.test(token)) {
    // A pm2 file written in JavaScript is not read and not run.
    st.failed = true;
    return;
  }
  if (/\.(?:json|ya?ml)$/.test(token)) {
    // The apps of a JSON or YAML pm2 file are commands of their own.
    const key = clean(token);
    if (st.processFiles.has(key)) {
      // Already expanded: what it starts is counted once.
      return;
    }
    const apps =
      st.processFiles.size >= maxStartProcessFiles
        ? null
        : (st.ctx.processFile?.(token) ?? null);
    st.processFiles.add(key);
    if (apps === null || nesting + 1 > maxStartNesting) {
      st.failed = true;
      return;
    }
    for (const app of apps) {
      st.queue.push({ steps: [[...app]], nesting: nesting + 1 });
    }
    return;
  }
  entry(st, token);
}

function readShell(st: State, words: readonly string[], nesting: number): void {
  for (let i = 1; i < words.length; i++) {
    const w = words[i] ?? "";
    if (w === "--") {
      return;
    }
    if (w === "-o" || w === "+o") {
      i++;
      continue;
    }
    if (!/^[-+][A-Za-z]+$/.test(w)) {
      return;
    }
    if (w.startsWith("-") && w.includes("c")) {
      const text = words[i + 1];
      if (text === undefined) {
        return;
      }
      if (nesting + 1 > maxStartNesting) {
        st.failed = true;
        return;
      }
      const split = splitShell(text);
      if (split.broken) {
        st.failed = true;
        return;
      }
      st.queue.push({ steps: split.steps, nesting: nesting + 1 });
      return;
    }
  }
}

/** readScript follows the script of package.json that `npm run` or `npm start` runs. */
function readScript(st: State, name: string, nesting: number): void {
  st.sawNpm = true;
  if (st.followed.has(name)) {
    return;
  }
  st.followed.add(name);
  const text = st.ctx.scripts.get(name);
  if (text === undefined) {
    if (name === "start") {
      // Without a start script npm start runs `node server.js`.
      entry(st, "server.js");
    }
    return;
  }
  const split = scriptText(st.ctx, text);
  if (split.broken) {
    st.failed = true;
    return;
  }
  st.queue.push({ steps: split.steps, nesting });
}

/** splitCache keeps the split scripts of a package, so that many commands that run the same script read it once. */
const splitCache = new WeakMap<
  ReadonlyMap<string, string>,
  Map<string, ShellText>
>();

/** scriptText is splitShell of the text of a script of the package, from the cache when it was split before. */
function scriptText(ctx: StartContext, text: string): ShellText {
  let cache = splitCache.get(ctx.scripts);
  if (cache === undefined) {
    cache = new Map();
    splitCache.set(ctx.scripts, cache);
  }
  let split = cache.get(text);
  if (split === undefined) {
    split = splitShell(text);
    cache.set(text, split);
  }
  return split;
}

/** entry records the file a token names, or that it names none. */
function entry(st: State, token: string): void {
  const file = st.ctx.resolve(token);
  if (file === "") {
    st.failed = true;
    return;
  }
  if (!st.seen.has(file)) {
    st.seen.add(file);
    st.files.push(file);
  }
}
