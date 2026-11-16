import { clean, ext } from "../gocompat/path.ts";
import { compareBytes } from "../gocompat/strings.ts";
import { splitSteps } from "./testchain.ts";
import { skipAssignments } from "./testcommand.ts";

// GeneratorScript is a script of a package.json that schema.drift runs: a
// name and arguments that fit the written definition of a generator script
// (README, "Generator scripts") and a command that is a plain `node <file>`
// call.
export interface GeneratorScript {
  // name is the script's name in package.json.
  name: string;
  // env holds the VAR=value assignments in front of the command (empty for
  // none; Go has nil).
  env: Map<string, string>;
  // file is the .js, .cjs or .mjs file the command runs, as a clean path
  // relative to the package folder.
  file: string;
  // args are the arguments after the file (empty for none; Go has nil).
  args: string[];
}

// generatorNameWords splits a script name into lower-case words at `:`, `-`,
// `_` and `.`, and drops the empty ones. One pass over the name, so a name of
// any length costs time linear in it. Go lower-cases with strings.ToLower,
// which maps a few non-ASCII letters differently from JavaScript; the words
// compared are ASCII.
function generatorNameWords(name: string): string[] {
  const words: string[] = [];
  let start = 0;
  for (let i = 0; i <= name.length; i++) {
    const c = i < name.length ? name.charCodeAt(i) : 0x3a;
    if (c !== 0x3a && c !== 0x2d && c !== 0x5f && c !== 0x2e) continue;
    if (i > start) words.push(name.slice(start, i).toLowerCase());
    start = i + 1;
  }
  return words;
}

// leadingGenerateWords are the words that make a script a generator when the
// name starts with one of them.
const leadingGenerateWords = new Set(["generate", "gen", "codegen"]);
// subjectWords and actionWords: a name that holds one of each is a generator.
const subjectWords = new Set(["schema", "openapi", "swagger"]);
const actionWords = new Set([
  "generate",
  "gen",
  "build",
  "update",
  "write",
  "export",
  "dump",
  "sync",
]);
// excludedWords are the words that rule a script out whatever else its name
// holds: it serves, watches, checks, changes a database or publishes.
const excludedWords = new Set([
  "serve",
  "server",
  "start",
  "dev",
  "watch",
  "ui",
  "validate",
  "lint",
  "check",
  "test",
  "verify",
  "migrate",
  "migration",
  "drop",
  "seed",
  "publish",
  "deploy",
  "release",
  "upload",
  "push",
]);
// excludedArguments are the arguments that rule a script out.
const excludedArguments = ["--publish", "--force", "--watch", "--serve"];

// generatorName says whether a script name points to generation: its words
// (split at `:`, `-`, `_` and `.`) start with `generate`, `gen` or `codegen`,
// or hold one of `schema`, `openapi`, `swagger` together with one of
// `generate`, `gen`, `build`, `update`, `write`, `export`, `dump`, `sync`; and
// none of the words is in excludedWords. Words are compared whole, so
// `genesis` and `schemas` are neither. A name that fits no point is refused:
// the rule errs on the safe side (spec 19, finding P11).
export function generatorName(name: string): boolean {
  const words = generatorNameWords(name);
  const first = words[0];
  if (first === undefined) return false;
  if (words.some((w) => excludedWords.has(w))) return false;
  if (leadingGenerateWords.has(first)) return true;
  return (
    words.some((w) => subjectWords.has(w)) &&
    words.some((w) => actionWords.has(w))
  );
}

// excludedArgument says whether an argument is one of excludedArguments, also
// in the `--flag=value` form.
function excludedArgument(arg: string): boolean {
  return excludedArguments.some((x) => arg === x || arg.startsWith(x + "="));
}

// generatorScripts returns the generator scripts of a package.json in name
// order. A script is one when its name points to generation
// (generatorName), its arguments hold none of excludedArguments and its
// command, after the leading `VAR=value`
// assignments, is exactly `node <relative .js, .cjs or .mjs file>
// [arguments]` with no shell syntax: no `&&`, pipe, redirect, substitution or
// variable expansion. Anything else is ignored. scripts holds the package's
// scripts that are strings; nothing is run.
export function generatorScripts(
  scripts: ReadonlyMap<string, string>,
): GeneratorScript[] {
  const out: GeneratorScript[] = [];
  for (const [name, text] of scripts) {
    if (!generatorName(name)) continue;
    const g = plainNodeCall(name, text);
    if (g && !g.args.some(excludedArgument)) out.push(g);
  }
  return out.sort((a, b) => compareBytes(a.name, b.name));
}

// plainNodeCall reads a command that is exactly one `node <file> [args]`
// call.
function plainNodeCall(name: string, text: string): GeneratorScript | null {
  const { steps, problem } = splitSteps(text);
  const step = steps[0];
  if (problem !== "" || steps.length !== 1 || !step) return null;
  const words = step.words;
  const g: GeneratorScript = { name, env: new Map(), file: "", args: [] };
  const i = skipAssignments(words, 0, g.env);
  // The first word after node is the file: an option such as -e or
  // --require would run other code than the file.
  if (i + 1 >= words.length || words[i] !== "node") return null;
  const file = clean(words[i + 1] ?? "");
  if (![".js", ".cjs", ".mjs"].includes(ext(file))) return null;
  if (
    file.startsWith("/") ||
    file === ".." ||
    file.startsWith("../") ||
    file.startsWith("-")
  ) {
    return null;
  }
  g.file = file;
  g.args = words.slice(i + 2);
  return g;
}
