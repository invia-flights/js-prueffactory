import { base } from "../gocompat/path.ts";
import { cut } from "./nodetestargs.ts";
import type { LeftOutStep } from "./testchain.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";

// TestRunner is a test runner milestone 1 can run.
export type TestRunner = "mocha" | "node:test";

export const RunnerMocha: TestRunner = "mocha";
export const RunnerNodeTest: TestRunner = "node:test";

// Reason codes of a test command that cannot be run.
// CodeTestRunnerUnsupported is a runner the script names that is not
// supported, such as Jest.
export const CodeTestRunnerUnsupported = "test_runner_unsupported";
// CodeTestCommandUnsupported is a script that is not a plain test runner
// command: shell syntax, a wrapper script, an npm script.
export const CodeTestCommandUnsupported = "test_command_unsupported";

// Unsupported says why a package cannot be handled in this release. code is
// a stable reason code for the Report.
export interface Unsupported {
  readonly code: ReasonCode;
  readonly reason: string;
}

// TestSetup is how a package runs its own tests, read from `scripts.test` or
// from a Mocha config file. It is what the project says; nothing was run.
export interface TestSetup {
  // suites are the runner invocations of the package, in the order they
  // run. Empty when unsupported is set.
  suites: Suite[];
  // script is the text of `scripts.test`, empty when the tests come from a
  // config file.
  script: string;
  // unsupported is set when the package has tests this release cannot run.
  unsupported: Unsupported | null;
  // leftOut lists the steps of the test script chain that are not run
  // because another Check covers them: linters.
  leftOut: LeftOutStep[];
}

// Suite is one runner invocation of a package's tests: from one test command
// or from one step of a chain.
export interface Suite {
  runner: TestRunner;
  // args are the arguments the project gives the runner: everything after
  // `mocha`, and everything after `node` for node:test, `--test` included.
  args: string[];
  // env holds the VAR=value assignments in front of the command and the ones
  // `cross-env` takes. They become container environment variables. Go's map
  // has no order: read it sorted.
  env: Map<string, string>;
  // dropped is the leading `c8` or `nyc` with its own options, which the
  // tool does not run. Empty when there was none.
  dropped: string;
  // origin names the suite: the npm script its command is in, "scripts.test"
  // when that is the test script itself, or the name of the `.mocharc.*` file
  // that made the package a Mocha package. Suites that would share a name get
  // a number: "test:unit#1".
  origin: string;
}

export function newSuite(fields: Partial<Suite> = {}): Suite {
  return {
    runner: RunnerMocha,
    args: [],
    env: new Map(),
    dropped: "",
    origin: "",
    ...fields,
  };
}

// placeholderTest is what `npm init` writes. It is a test script that runs no
// tests, so the package counts as having none. Go's \s is [\t\n\f\r ].
export const placeholderTest =
  /^echo[\t\n\f\r ]+["']?Error: no test specified["']?[\t\n\f\r ]*&&[\t\n\f\r ]*exit[\t\n\f\r ]+1$/;

export const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

// skipAssignments skips the `VAR=value` words from words[start] on and
// returns the index of the first word after them. They are added to env when
// it is given.
export function skipAssignments(
  words: readonly string[],
  start: number,
  env?: Map<string, string>,
): number {
  let i = start;
  for (; i < words.length && assignment.test(words[i] ?? ""); i++) {
    if (env !== undefined) {
      const [k, v] = cut(words[i] ?? "", "=");
      env.set(k, v);
    }
  }
  return i;
}

// skipEnvWords skips what a step starts with before its program: the
// assignments, then `cross-env` and the assignments it takes. It returns the
// index of the first word after them; `cross-env-shell` is none of them.
export function skipEnvWords(
  words: readonly string[],
  start: number,
  env?: Map<string, string>,
): number {
  const i = skipAssignments(words, start, env);
  return words[i] === "cross-env" ? skipAssignments(words, i + 1, env) : i;
}

// namedRunners are the test runners people use that this release does not
// run, by the word the script uses for them.
export const namedRunners = new Map([
  ["jest", "Jest"],
  ["vitest", "Vitest"],
  ["ava", "AVA"],
  ["tap", "tap"],
  ["jasmine", "Jasmine"],
  ["karma", "Karma"],
  ["playwright", "Playwright"],
  ["cypress", "Cypress"],
  ["tape", "tape"],
  ["uvu", "uvu"],
  ["lab", "lab"],
  ["mocha-parallel-tests", "mocha-parallel-tests"],
]);

export function isWrapper(word: string): boolean {
  const b = base(word);
  return b === "c8" || b === "nyc";
}

export function isMochaWord(word: string): boolean {
  const b = base(word);
  return b === "mocha" || b === "_mocha";
}

// mochaStartFile is the path of Mocha's own start file: `bin/mocha.js` (also
// as `bin/mocha`) and `bin/_mocha` of the package `mocha`.
const mochaStartFile = /(?:^|\/)mocha\/bin\/_?mocha(?:\.js)?$/;

// isMochaStart says whether the words after `node` start with Mocha's own
// start file, so that `node node_modules/mocha/bin/mocha.js test/` is Mocha
// with the arguments after the file. An option of node in front of the file
// is not read: the tool cannot tell which of them Mocha would pass on.
export function isMochaStart(rest: readonly string[]): boolean {
  return mochaStartFile.test(rest[0] ?? "");
}

// LeftOutKind says why a step is not run and which Check covers it: a
// linter (lint.existing), a type check that writes no file (the type
// Checks) or a format check that changes no file.
export type LeftOutKind = "lint" | "type-check" | "format-check";

// harmlessStep says whether the program with its arguments only checks and
// writes nothing: `tsc` with `--noEmit`, `prettier` with `--check`, `-c`,
// `--list-different` or `-l`. A `tsc` that may emit files or never ends
// (`--build`, `--watch`, `--noEmit false`) and a `prettier` that writes
// (`--write`) are no harmless step.
export function harmlessStep(
  program: string,
  args: readonly string[],
): LeftOutKind | null {
  switch (base(program)) {
    case "tsc": {
      let noEmit = false;
      for (let i = 0; i < args.length; i++) {
        const a = (args[i] ?? "").toLowerCase();
        if (["--build", "-b", "--watch", "-w"].includes(a)) return null;
        if (a === "--noemit=false") return null;
        if (a === "--noemit" && (args[i + 1] ?? "").toLowerCase() === "false") {
          return null;
        }
        if (a === "--noemit" || a === "--noemit=true") noEmit = true;
      }
      return noEmit ? "type-check" : null;
    }
    case "prettier": {
      let check = false;
      for (const a of args) {
        if (a === "--write") return null;
        if (!a.startsWith("--") && a.startsWith("-") && a.includes("w")) {
          return null;
        }
        if (["--check", "-c", "--list-different", "-l"].includes(a)) {
          check = true;
        }
      }
      return check ? "format-check" : null;
    }
    default:
      return null;
  }
}

// launcherOptions are the options of `npx` and `npm exec` that the tool
// skips on its way to the program they start. A package named with `-p` or
// `--package`, a `--call` string and every other option is not in the table:
// the tool cannot tell which program starts then.
const launcherOptions = new Set([
  "--no-install",
  "--no",
  "--yes",
  "-y",
  "--quiet",
  "-q",
  "--silent",
  "--prefer-offline",
  "--offline",
  "--ignore-existing",
]);

// launchedProgram returns the index of the program that `npx …` or
// `npm exec …` at words[i] starts, or null when words[i] is no launcher, the
// launcher has an option that is not in the table, or no program follows.
export function launchedProgram(
  words: readonly string[],
  i: number,
): number | null {
  let j: number;
  switch (words[i]) {
    case "npx":
      j = i + 1;
      break;
    case "npm": {
      const o = skipNPMOptions(words, i + 1);
      if (o.workspace !== "") return null;
      if (words[o.next] !== "exec" && words[o.next] !== "x") return null;
      j = o.next + 1;
      break;
    }
    default:
      return null;
  }
  for (; j < words.length; j++) {
    const w = words[j] ?? "";
    if (w === "--") {
      j++;
      break;
    }
    if (!w.startsWith("-")) break;
    if (!launcherOptions.has(w)) return null;
  }
  return j < words.length ? j : null;
}

// workspaceOptions select another package than the one the script is in.
const workspaceOptions = new Set([
  "-w",
  "--workspace",
  "-ws",
  "--workspaces",
  "--include-workspace-root",
  "--iwr",
  "--prefix",
  "-C",
]);

// valueOptions are npm options that take their value as the next word when
// it is not joined with `=`.
const valueOptions = new Set([
  "--loglevel",
  "--registry",
  "--cache",
  "--userconfig",
  "--logs-dir",
]);

// skipNPMOptions skips the options of npm from words[start] on (a lone `--`
// is no option). It returns the index of the first word after them, or, at
// the first workspace option, that option as workspace.
export function skipNPMOptions(
  words: readonly string[],
  start: number,
): { next: number; workspace: string } {
  let i = start;
  while (
    i < words.length &&
    (words[i] ?? "").startsWith("-") &&
    words[i] !== "--"
  ) {
    const w = words[i] ?? "";
    const [opt, , joined] = cut(w, "=");
    i++;
    if (workspaceOptions.has(opt)) return { next: i, workspace: w };
    if (valueOptions.has(opt) && !joined && i < words.length) i++;
  }
  return { next: i, workspace: "" };
}

// nodeOptionsWithValue are node options that take their value as the next
// word, so that the word is not read as the start of the program.
const nodeOptionsWithValue = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--input-type",
  "--env-file",
]);

// isNodeTest says whether the words after `node` run Node's test runner:
// `--test` stands before the first word that is not an option. After a word
// that is not an option, `--test` is an argument of that program.
export function isNodeTest(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i] ?? "";
    if (w === "--test" || w.startsWith("--test=")) return true;
    if (!w.startsWith("-")) return false;
    if (nodeOptionsWithValue.has(w)) i++;
  }
  return false;
}

// WrapperOptions are the options of a coverage wrapper that the tool skips:
// flags stand alone (a flag may be joined with `=value`, and `--no-<flag>`
// negates it), values take the next word unless joined with `=`.
interface WrapperOptions {
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlySet<string>;
}

// wrapperOptions is the closed table of options per wrapper. An option that
// is not in it makes the step unsupported: the tool cannot tell whether it
// takes a value, so it cannot tell where the runner starts.
const wrapperOptions = new Map<string, WrapperOptions>([
  [
    "c8",
    {
      flags: new Set([
        "-a",
        "--all",
        "--allowExternal",
        "--allow-external",
        "--skipFull",
        "--skip-full",
        "--exclude-node-modules",
        "--excludeNodeModules",
        "--exclude-after-remap",
        "--excludeAfterRemap",
        "--clean",
        "--per-file",
        "--perFile",
        "--check-coverage",
        "--checkCoverage",
        "--100",
        "--merge-async",
        "--mergeAsync",
        "--experimental-monocart",
      ]),
      values: new Set([
        "-r",
        "--reporter",
        "-o",
        "--reports-dir",
        "--reportsDir",
        "--src",
        "-n",
        "--include",
        "-x",
        "--exclude",
        "-e",
        "--extension",
        "-c",
        "--config",
        "--temp-directory",
        "--tempDirectory",
        "--lines",
        "--functions",
        "--branches",
        "--statements",
      ]),
    },
  ],
  [
    "nyc",
    {
      flags: new Set([
        "-a",
        "--all",
        "-s",
        "--silent",
        "--cache",
        "--clean",
        "--check-coverage",
        "--per-file",
        "--exclude-node-modules",
        "--skip-full",
        "--es-modules",
        "--instrument",
        "--source-map",
        "--produce-source-map",
        "--compact",
        "--eager",
        "--show-process-tree",
        "--hook-require",
        "--hook-run-in-context",
        "--hook-run-in-this-context",
        "--use-spawn-wrap",
      ]),
      values: new Set([
        "-r",
        "--reporter",
        "--report-dir",
        "-t",
        "--temp-dir",
        "--temp-directory",
        "-n",
        "--include",
        "-x",
        "--exclude",
        "-e",
        "--extension",
        "-i",
        "--require",
        "--lines",
        "--functions",
        "--branches",
        "--statements",
        "--cwd",
        "--nycrc-path",
        "--ignore-class-method",
      ]),
    },
  ],
]);

// skipWrapperOptions skips the options of the wrapper at words[i - 1] from
// words[i] on. It returns the index of the first word after them, or the
// option that is not in the table of the wrapper. A lone `--` ends them.
export function skipWrapperOptions(
  wrapper: string,
  words: readonly string[],
  start: number,
): { next: number } | { unknown: string } {
  const table = wrapperOptions.get(base(wrapper));
  let i = start;
  for (;;) {
    const w = words[i] ?? "";
    if (i >= words.length || !w.startsWith("-")) return { next: i };
    if (w === "--") return { next: i + 1 };
    const [name, , joined] = cut(w, "=");
    if (table?.values.has(name) === true) {
      i += joined ? 1 : 2;
      continue;
    }
    const negated = name.startsWith("--no-") ? "--" + name.slice(5) : name;
    if (table?.flags.has(name) === true || table?.flags.has(negated) === true) {
      i++;
      continue;
    }
    return { unknown: w };
  }
}
