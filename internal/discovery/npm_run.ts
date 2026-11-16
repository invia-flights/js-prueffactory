import { cut } from "./nodetestargs.ts";

// The one parser of what follows the word `npm` in a step of a script:
// `npm [options] <command> [options] [<script>] [options] [-- <arguments>]`.
// The test chain, the Init services and the start command read their `npm`
// steps with it and decide for themselves what a command or a problem means
// for them. It reads the words only; nothing is run.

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

// NpmRun is what the words of an `npm` step are. The problems come in the
// order the words are read: an option that selects another package, no
// command, no script after `run`, a command that is none of the five.
export type NpmRun =
  // workspace: an option that selects another package (`--workspace`,
  // `--prefix`, ...), the first one found.
  | { kind: "workspace"; option: string }
  // no-command: nothing follows the options.
  | { kind: "no-command" }
  // no-script: `run` or `run-script` with no script name.
  | { kind: "no-script"; command: string }
  // other: a command that runs no script of the package (`install`, `exec`).
  | { kind: "other"; command: string }
  // script: `run <script>`, `run-script <script>`, `start` (script `start`) or
  // `test`, `t`, `tst` (script `test`). command is the word as written.
  // extra holds the words after `--`; stray is the first word that stands
  // after the script without `--` (npm takes it for an argument of its own),
  // or null. `start` is read as far as the command only: nothing after it is
  // looked at, extra is empty and stray null.
  | {
      kind: "script";
      command: string;
      script: string;
      extra: string[];
      stray: string | null;
    };

// parseNpmRun reads the words of an `npm` step from words[start] on, the first
// word after `npm`. Options before and after the command and the script are
// skipped, but not the ones that select another package (see skipNPMOptions).
export function parseNpmRun(words: readonly string[], start = 0): NpmRun {
  let i = start;
  // options skips npm options and reports a workspace option.
  const options = (): string => {
    const skipped = skipNPMOptions(words, i);
    i = skipped.next;
    return skipped.workspace;
  };
  let bad = options();
  if (bad !== "") return { kind: "workspace", option: bad };
  if (i >= words.length) return { kind: "no-command" };
  const command = words[i] ?? "";
  i++;
  let script: string;
  switch (command) {
    case "start":
      return {
        kind: "script",
        command,
        script: "start",
        extra: [],
        stray: null,
      };
    case "test":
    case "t":
    case "tst":
      script = "test";
      break;
    case "run":
    case "run-script":
      bad = options();
      if (bad !== "") return { kind: "workspace", option: bad };
      if (i >= words.length || words[i] === "--") {
        return { kind: "no-script", command };
      }
      script = words[i] ?? "";
      i++;
      break;
    default:
      return { kind: "other", command };
  }
  bad = options();
  if (bad !== "") return { kind: "workspace", option: bad };
  if (i < words.length && words[i] !== "--") {
    return {
      kind: "script",
      command,
      script,
      extra: [],
      stray: words[i] ?? "",
    };
  }
  return {
    kind: "script",
    command,
    script,
    extra: words.slice(i + 1),
    stray: null,
  };
}
