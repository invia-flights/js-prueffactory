import { base } from "../gocompat/path.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { shownWord } from "../checks/shown_text.ts";
import { appendAll } from "../gocompat/append.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import { splitSteps } from "./testchain.ts";
import {
  assignment,
  CodeTestRunnerUnsupported,
  isMochaWord,
  isWrapper,
  namedRunners,
  type Unsupported,
} from "./testcommand.ts";

// CodeTestScriptMissing is the reason code of a package whose tests are run
// by Mocha or `node --test` in a script other than `test`. The tool runs the
// `test` script only.
export const CodeTestScriptMissing: ReasonCode = "test_script_missing";

// FoundRunner is a test runner that a package uses in a place the tool does
// not read as its test command: where it was found, and whether this release
// runs it at all.
export interface FoundRunner {
  // name is how the runner reads in a reason: "Jest", "Mocha", "node --test".
  readonly name: string;
  // supported is true for Mocha and `node --test`, which the tool runs from
  // the `test` script or from a Mocha config.
  readonly supported: boolean;
  // place says where it was found: "the script test:unit", "the file
  // jest.config.js" or "the jest key of package.json".
  readonly place: string;
}

// configFiles are the config files of the named runners that sit in the
// package folder, by file name.
const configFiles: readonly [RegExp, string][] = [
  [/^jest\.config\.(?:js|ts|mjs|cjs|json)$/, "jest"],
  [/^vitest\.config\.(?:js|ts|mjs|cjs|mts|cts)$/, "vitest"],
  [/^ava\.config\.(?:js|mjs|cjs)$/, "ava"],
  [/^karma\.conf\.(?:js|ts|cjs)$/, "karma"],
  [/^playwright\.config\.(?:js|ts|mjs|cjs)$/, "playwright"],
  [/^cypress\.config\.(?:js|ts|mjs|cjs)$/, "cypress"],
  [/^jasmine\.json$/, "jasmine"],
  [/^\.taprc$/, "tap"],
];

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
// `--test` stands before the first word that is not an option.
function isNodeTest(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i] ?? "";
    if (w === "--test" || w.startsWith("--test=")) return true;
    if (!w.startsWith("-")) return false;
    if (nodeOptionsWithValue.has(w)) i++;
  }
  return false;
}

// runnerAt names the runner that the word at words[i] starts, or null.
function runnerAt(words: readonly string[], i: number): FoundRunnerName | null {
  const w = words[i] ?? "";
  if (isMochaWord(w)) return { name: "Mocha", supported: true };
  if (w === "node") {
    return isNodeTest(words.slice(i + 1))
      ? { name: "node --test", supported: true }
      : null;
  }
  const named = namedRunners.get(base(w));
  if (named !== undefined) return { name: named, supported: false };
  return null;
}

interface FoundRunnerName {
  readonly name: string;
  readonly supported: boolean;
}

// stepRunner is the runner a step of a script starts. After the assignments,
// `cross-env` and its assignments the step's first word is the program;
// behind a wrapper (`c8`, `nyc`, `npx`, `npm exec`) the first runner word of
// the step is.
function stepRunner(words: readonly string[]): FoundRunnerName | null {
  let i = 0;
  const skipAssignments = () => {
    while (i < words.length && assignment.test(words[i] ?? "")) i++;
  };
  skipAssignments();
  if (words[i] === "cross-env") {
    i++;
    skipAssignments();
  }
  const first = words[i] ?? "";
  const wrapper =
    isWrapper(first) ||
    first === "npx" ||
    (first === "npm" && words[i + 1] === "exec");
  if (!wrapper) return runnerAt(words, i);
  for (let j = i + 1; j < words.length; j++) {
    const found = runnerAt(words, j);
    if (found !== null) return found;
  }
  return null;
}

// scriptRunners returns the runner of every script other than `test`, in
// script name order. A script the tool cannot split names none.
function scriptRunners(scripts: ReadonlyMap<string, string>): FoundRunner[] {
  const found: FoundRunner[] = [];
  for (const name of sortStrings([...scripts.keys()])) {
    if (name === "test") continue;
    const { steps, problem } = splitSteps(scripts.get(name) ?? "");
    if (problem !== "") continue;
    for (const st of steps) {
      const r = stepRunner(st.words);
      if (r === null) continue;
      found.push({
        ...r,
        place: `the script ${shownWord(name, "script name")}`,
      });
    }
  }
  return found;
}

// findOtherRunners looks for a runner in the places of a package other than
// its `test` script: the runner word of every other script, the config files
// of the named runners in the package folder, and the `jest` key of the
// manifest. It reads text and runs nothing.
export function findOtherRunners(
  scripts: ReadonlyMap<string, string>,
  rootFiles: readonly string[],
  jestKey: boolean,
): FoundRunner[] {
  const found = scriptRunners(scripts);
  for (const file of sortStrings([...rootFiles])) {
    for (const [pattern, word] of configFiles) {
      const name = namedRunners.get(word);
      if (name === undefined || !pattern.test(file)) continue;
      found.push({ name, supported: false, place: `the file ${file}` });
    }
  }
  if (jestKey) {
    found.push({
      name: "Jest",
      supported: false,
      place: "the jest key of package.json",
    });
  }
  return found;
}

// maxNamedPlaces is how many places a reason names before it says how many
// more there are.
const maxNamedPlaces = 20;

// otherRunnersUnsupported is the Unsupported of a package whose tests are
// somewhere else than its `test` script. A runner the tool refuses gives
// test_runner_unsupported; Mocha or `node --test` alone gives
// test_script_missing.
export function otherRunnersUnsupported(
  found: readonly FoundRunner[],
): Unsupported {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const f of found) {
    const item = `${f.name}, in ${f.place}`;
    if (!seen.has(item)) {
      seen.add(item);
      items.push(item);
    }
  }
  const shown = items.slice(0, maxNamedPlaces);
  if (items.length > shown.length) {
    appendAll(shown, [
      `and ${String(items.length - shown.length)} more places`,
    ]);
  }
  const list = shown.join("; ");
  const tail =
    "js-prueffactory runs the `test` script only, so it runs none of them";
  if (found.some((f) => !f.supported)) {
    return {
      code: CodeTestRunnerUnsupported,
      reason: `the package has no test script, but it has tests of a runner this release does not support (${list}); ${tail}`,
    };
  }
  return {
    code: CodeTestScriptMissing,
    reason: `the package has no test script, but other places hold a test runner (${list}); ${tail}; add a \`test\` script that runs them`,
  };
}
