import { base } from "../gocompat/path.ts";
import { trimSpace } from "../gocompat/strings.ts";
import { fields, utf8Length } from "../gocompat/strings.ts";
import { quote as codeSpan, withoutControls } from "../resultset/quote.ts";
import { shownCommand } from "../checks/shown_text.ts";
import {
  CodeTestCommandUnsupported,
  CodeTestRunnerUnsupported,
  harmlessStep,
  isMochaStart,
  isMochaWord,
  isNodeTest,
  isWrapper,
  launchedProgram,
  type LeftOutKind,
  namedRunners,
  newSuite,
  RunnerMocha,
  RunnerNodeTest,
  skipEnvWords,
  skipNPMOptions,
  skipWrapperOptions,
  type Suite,
  type TestSetup,
} from "./testcommand.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import { appendAll } from "../gocompat/append.ts";

// MaxScriptDepth is how many levels of `npm run` references a script may
// nest, for a test script and for the script of a deployment file. The
// script itself is level 0.
export const MaxScriptDepth = 5;

// MaxScriptSteps is how many steps a script may have between `&&`. A script
// with more makes the tests unsupported.
export const MaxScriptSteps = 200;

// tooManyStepsReason is the fixed reason of such a script.
const tooManyStepsReason = `the test script has more than ${String(MaxScriptSteps)} steps`;

// onlyRunners ends every reason a test command is refused.
const onlyRunners =
  "js-prueffactory runs only `mocha …` and `node … --test …`, and chains of them and of npm scripts that hold them joined with `&&`";

// LeftOutStep is a step of a test script chain that the tool does not run
// because another Check covers it or because it only checks: a linter, a
// type check, a format check. step is the text of the step, script the npm
// script it is in and kind what it is.
export interface LeftOutStep {
  readonly step: string;
  readonly script: string;
  readonly kind: LeftOutKind;
}

// Scripts are the string-valued scripts of a package.json, by name.
export type Scripts = ReadonlyMap<string, string>;

// resolveTestScript turns `scripts.test` of a package.json into the list of
// suites the package runs. scripts holds the package's scripts that are
// strings; it is the only input, and nothing is executed.
//
// The script is split on top-level `&&` only. A step is a runner command
// (`mocha …`, `node … --test …`, with the usual wrappers), a reference to
// another script of the package (`npm run <name>`, `npm run-script <name>`,
// `npm test`, `npm t`, followed recursively), or a lint, type check or format
// check step that is left out. Everything else makes the tests unsupported, and the reason names the
// step and the script it is in.
export function resolveTestScript(scripts: Scripts): TestSetup {
  const text = scripts.get("test") ?? "";
  const r = new ChainResolver(scripts);
  let result = r.resolve("test", [], new Map(), ["test"], "");
  if (!("problem" in result) && result.suites.length === 0) {
    result = unsupportedStep(
      `${scriptSubject("test", text)} has no test runner step (the lint steps are left out), so there is nothing to run; ${onlyRunners}`,
    );
  }
  if ("problem" in result) {
    return {
      script: text,
      suites: [],
      unsupported: { code: result.problem.code, reason: result.problem.reason },
      leftOut: [],
    };
  }
  nameRepeatedOrigins(result.suites);
  return {
    script: text,
    suites: result.suites,
    unsupported: null,
    leftOut: r.leftOut,
  };
}

// parseTestScript resolves a package whose only script is `scripts.test`.
// See resolveTestScript. (Go keeps it in testcommand.go.)
export function parseTestScript(script: string): TestSetup {
  return resolveTestScript(new Map([["test", script]]));
}

interface StepProblem {
  code: ReasonCode;
  reason: string;
}

type Resolved = { suites: Suite[] } | { problem: StepProblem };

// unsupportedStep is the problem of a test script this release cannot run,
// with its reason.
function unsupportedStep(reason: string): { problem: StepProblem } {
  return { problem: { code: CodeTestCommandUnsupported, reason } };
}

// maxQuotedBytes is the most of a text from the project that a reason quotes,
// its delimiters not counted. A longer text is cut after a whole word.
export const maxQuotedBytes = 200;

// quote shows a text from the project in a reason as one Markdown code span
// (see resultset.quote) of bounded length. A text of more than
// maxQuotedBytes keeps the words that fit, and "(cut)" follows the span; when
// the first word alone does not fit, nothing of it is shown. The cut falls
// between words, so a token written as one word is shown whole or not at
// all: Discovery has no Redactor yet, and the Report redacts the reason as a
// whole afterwards, which a half of a token would escape.
function quote(text: string): string {
  const line = fields(withoutControls(text)).join(" ");
  if (utf8Length(line) <= maxQuotedBytes) return codeSpan(line);
  let kept = "";
  let at = 0;
  while (at <= line.length) {
    const space = line.indexOf(" ", at);
    const next = space < 0 ? line.length : space;
    const candidate = line.slice(0, next);
    if (utf8Length(candidate) > maxQuotedBytes) break;
    kept = candidate;
    at = next + 1;
  }
  if (kept === "") {
    return `(cut: the first word is longer than ${String(maxQuotedBytes)} bytes)`;
  }
  return codeSpan(kept) + " (cut)";
}

// scriptSubject names a script in a reason.
function scriptSubject(name: string, text: string): string {
  if (name === "test") return "the test script " + quote(text);
  return `the npm script ${quote(name)} (${quote(text)})`;
}

// stepSubject names the step of a script that a reason is about. A script
// that is only that step is named as scriptSubject names it; a longer script
// is not quoted, and the step is named with the script it stands in.
function stepSubject(name: string, step: string, script: string): string {
  if (fields(step).join(" ") === fields(script).join(" ")) {
    return scriptSubject(name, script);
  }
  const of =
    name === "test" ? "the test script" : `the npm script ${quote(name)}`;
  return `the step ${quote(step)} of ${of}`;
}

// maxChainWork caps the references followed and the suites produced for one
// test script, so that scripts which reference each other several times at
// every level cannot blow up.
const maxChainWork = 64;

class ChainResolver {
  readonly scripts: Scripts;
  leftOut: LeftOutStep[] = [];
  // work counts the references followed and the suites produced so far.
  work = 0;

  constructor(scripts: Scripts) {
    this.scripts = scripts;
  }

  // tooMuch counts one more unit of work and reports the problem once the
  // total passes maxChainWork.
  tooMuch(subject: string): { problem: StepProblem } | null {
    this.work++;
    if (this.work <= maxChainWork) return null;
    return unsupportedStep(
      `${subject} makes the test script follow more than ${String(maxChainWork)} references and steps in total; ${onlyRunners}`,
    );
  }

  // resolve returns the suites of the script `name`. extra holds the
  // arguments after `--` of the reference to it, env the environment
  // variables the reference sets, stack the scripts being resolved (the last
  // one is name), and refSubject says how the reference reads in a reason.
  resolve(
    name: string,
    extra: readonly string[],
    env: ReadonlyMap<string, string>,
    stack: readonly string[],
    refSubject: string,
  ): Resolved {
    const text = this.scripts.get(name) ?? "";
    for (const hook of [
      { prefix: "pre", when: "before" },
      { prefix: "post", when: "after" },
    ]) {
      if (this.scripts.has(hook.prefix + name)) {
        return unsupportedStep(
          `the script ${quote(name)} has a ${quote(hook.prefix + name)} script that npm runs ${hook.when} it, and this release does not run lifecycle scripts, so it would not run what npm runs; ${onlyRunners}`,
        );
      }
    }
    const { steps, problem, failedStep } = splitSteps(text);
    switch (problem) {
      case "":
        break;
      case "quote":
        return unsupportedStep(
          `${stepSubject(name, failedStep, text)} has an unterminated quote`,
        );
      case "empty":
        return unsupportedStep(
          `${scriptSubject(name, text)} has an empty step next to a \`&&\`; ${onlyRunners}`,
        );
      default:
        return unsupportedStep(
          `${stepSubject(name, failedStep, text)} uses shell syntax (${problem === "`" ? quote(problem) : problem}) and is not run through a shell; ${onlyRunners}`,
        );
    }
    if (steps.length > MaxScriptSteps) {
      return unsupportedStep(tooManyStepsReason);
    }
    if (steps.length === 0) {
      return unsupportedStep(
        `${scriptSubject(name, text)} holds no command; ${onlyRunners}`,
      );
    }
    if (extra.length > 0 && steps.length > 1) {
      return unsupportedStep(
        `${refSubject} passes arguments after \`--\` to the script ${quote(name)}, which is a chain of steps and not one command; ${onlyRunners}`,
      );
    }
    const origin = name === "test" ? "scripts.test" : name;

    const suites: Suite[] = [];
    for (const st of steps) {
      const subject = stepSubject(name, st.text, text);
      const parsed = parseStep(st.words, env, subject);
      if ("problem" in parsed) return parsed;
      switch (parsed.kind) {
        case "left-out":
          this.leftOut.push({
            step: st.text,
            script: name,
            kind: parsed.leftOut,
          });
          break;
        case "runner": {
          const s = parsed.suite;
          s.origin = origin;
          if (extra.length > 0) s.args = [...s.args, ...extra];
          const p = this.tooMuch(subject);
          if (p) return p;
          suites.push(s);
          break;
        }
        case "npm": {
          const ref = parseNPMReference(parsed.npm, subject);
          if ("problem" in ref) return ref;
          if (!this.scripts.has(ref.name)) {
            return unsupportedStep(
              `${subject} refers to the script ${quote(ref.name)}, which does not exist in the package.json; ${onlyRunners}`,
            );
          }
          if (stack.includes(ref.name)) {
            return unsupportedStep(
              `${subject} refers to the script ${quote(ref.name)} again, a reference cycle (${quote([...stack, ref.name].join(" -> "))}); ${onlyRunners}`,
            );
          }
          if (stack.length > MaxScriptDepth) {
            return unsupportedStep(
              `${subject} refers to the script ${quote(ref.name)}, which is nested more than ${String(MaxScriptDepth)} levels deep; ${onlyRunners}`,
            );
          }
          const p = this.tooMuch(subject);
          if (p) return p;
          const inner = this.resolve(
            ref.name,
            [...ref.extra, ...extra],
            parsed.env,
            [...stack, ref.name],
            subject,
          );
          if ("problem" in inner) return inner;
          // A wrapper in front of the reference wraps the script's runner.
          for (const s of inner.suites) {
            s.dropped = [parsed.dropped, s.dropped]
              .filter((d) => d !== "")
              .join(" ");
          }
          appendAll(suites, inner.suites);
          break;
        }
      }
    }
    return { suites };
  }
}

// nameRepeatedOrigins numbers the suites that share an origin, so that every
// suite has a name of its own: `a#1`, `a#2`.
function nameRepeatedOrigins(suites: Suite[]): void {
  const count = new Map<string, number>();
  for (const s of suites) count.set(s.origin, (count.get(s.origin) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const s of suites) {
    const o = s.origin;
    if ((count.get(o) ?? 0) > 1) {
      const n = (seen.get(o) ?? 0) + 1;
      seen.set(o, n);
      s.origin = `${o}#${String(n)}`;
    }
  }
}

// --- one step ---

// ParsedStep is what one step of a chain is. env holds the variables set in
// front of it, with the inherited ones.
type ParsedStep =
  | { kind: "runner"; suite: Suite; env: Map<string, string> }
  | { kind: "left-out"; leftOut: LeftOutKind }
  | {
      kind: "npm";
      npm: string[];
      env: Map<string, string>;
      dropped: string;
    };

const lintPrograms = new Set(["eslint", "biome"]);

// parseStep decides what one step is. subject says how the step reads in a
// reason. inherited holds the variables of the references the step is
// reached through.
function parseStep(
  words: readonly string[],
  inherited: ReadonlyMap<string, string>,
  subject: string,
): ParsedStep | { problem: StepProblem } {
  const unsupported = (code: ReasonCode, msg: string) => ({
    problem: { code, reason: `${subject} ${msg}; ${onlyRunners}` },
  });
  const cmd = newSuite();
  const env = new Map(inherited);
  let i = 0;
  // wrappers are the wrapper words and options that the tool does not run,
  // in the order they stand.
  const wrappers: string[] = [];
  let wrapper = "";
  // launcher is the `npx` or `npm` in front of the program, or "".
  let launcher = "";
  // The rules of the start of a step hold again after every wrapper and its
  // options: assignments, `cross-env`, `npm run`, a linter, another wrapper.
  for (;;) {
    i = skipEnvWords(words, i, env);
    if (words[i] === "cross-env-shell") {
      return unsupported(
        CodeTestCommandUnsupported,
        "uses cross-env-shell, which needs a shell",
      );
    }
    if (i >= words.length) {
      return unsupported(
        CodeTestCommandUnsupported,
        wrapper === ""
          ? "holds no command"
          : `ends after ${wrapper}, with no test runner for it to wrap`,
      );
    }
    // `npx` and `npm exec` start the program that follows them. A reason
    // still names the launcher as the word the step starts with.
    const launched = launchedProgram(words, i);
    if (launched !== null) {
      launcher = words[i] ?? "";
      i = launched;
    }
    if (words[i] === "npm") {
      return {
        kind: "npm",
        npm: words.slice(i + 1),
        env,
        dropped: wrappers.join(" "),
      };
    }
    if (lintPrograms.has(base(words[i] ?? ""))) {
      return { kind: "left-out", leftOut: "lint" };
    }
    const harmless = harmlessStep(words[i] ?? "", words.slice(i + 1));
    if (harmless !== null) return { kind: "left-out", leftOut: harmless };
    if (!isWrapper(words[i] ?? "")) break;
    launcher = "";
    wrapper = base(words[i] ?? "");
    const skipped = skipWrapperOptions(wrapper, words, i + 1);
    if ("unknown" in skipped) {
      return unsupported(
        CodeTestCommandUnsupported,
        `has the option ${quote(shownCommand(skipped.unknown))} after ${wrapper}, which is not one of the options of ${wrapper} that js-prueffactory skips`,
      );
    }
    wrappers.push(words.slice(i, skipped.next).join(" "));
    i = skipped.next;
  }
  cmd.dropped = wrappers.join(" ");

  const word = words[i] ?? "";
  // startWord is the word a reason says the step starts with.
  const startWord = launcher !== "" ? launcher : word;
  if (isMochaWord(word)) {
    cmd.runner = RunnerMocha;
    cmd.args = words.slice(i + 1);
  } else if (word === "node" && isMochaStart(words.slice(i + 1))) {
    cmd.runner = RunnerMocha;
    cmd.args = words.slice(i + 2);
  } else if (word === "node") {
    const rest = words.slice(i + 1);
    if (!isNodeTest(rest)) {
      return unsupported(
        CodeTestCommandUnsupported,
        rest.includes("--test")
          ? `runs a script of the project (node ${quote(shownCommand(rest.find((w) => !w.startsWith("-")) ?? ""))}), and the --test after it is an argument of that script, not of node`
          : "runs node without --test, so it is a script of the project and not a test runner",
      );
    }
    cmd.runner = RunnerNodeTest;
    cmd.args = rest;
  } else if (wrapper !== "") {
    const name = namedRunners.get(base(word));
    if (name !== undefined) {
      return unsupported(
        CodeTestRunnerUnsupported,
        `runs ${name}, which is not supported`,
      );
    }
    return unsupported(
      CodeTestCommandUnsupported,
      `has the word ${quote(shownCommand(startWord))} after ${wrapper}, which is no option of ${wrapper}, no assignment, no \`cross-env\`, no \`npm run\` and not the test runner`,
    );
  } else {
    for (const w of words.slice(i)) {
      const name = namedRunners.get(base(w));
      if (name !== undefined) {
        return unsupported(
          CodeTestRunnerUnsupported,
          `runs ${name}, which is not supported`,
        );
      }
    }
    return unsupported(
      CodeTestCommandUnsupported,
      `is not a test runner command (it starts with ${quote(startWord)})`,
    );
  }
  cmd.env = new Map(env);
  return { kind: "runner", suite: cmd, env };
}

// --- npm run <name> ---

// ScriptReference is a step that runs another script of the package. extra
// holds the arguments after `--`.
interface ScriptReference {
  name: string;
  extra: string[];
}

// parseNPMReference reads what follows `npm` in a step: options (ignored,
// except workspace options), the command (`run`, `run-script`, `test`, `t`),
// the script name and the arguments after `--`.
function parseNPMReference(
  words: readonly string[],
  subject: string,
): ScriptReference | { problem: StepProblem } {
  const fail = (msg: string): { problem: StepProblem } => ({
    problem: {
      code: CodeTestCommandUnsupported,
      reason: `${subject} ${msg}; ${onlyRunners}`,
    },
  });
  let i = 0;
  // options skips npm options and reports a workspace option.
  const options = (): string => {
    const skipped = skipNPMOptions(words, i);
    i = skipped.next;
    return skipped.workspace;
  };
  const workspaceFail = (bad: string) =>
    fail(
      `uses the npm option ${quote(bad)}, which selects another package (workspace options are not supported)`,
    );
  let bad = options();
  if (bad !== "") return workspaceFail(bad);
  if (i >= words.length) return fail("runs npm without a command");
  const cmd = words[i] ?? "";
  i++;
  const ref: ScriptReference = { name: "", extra: [] };
  switch (cmd) {
    case "test":
    case "t":
    case "tst":
      ref.name = "test";
      break;
    case "run":
    case "run-script":
      bad = options();
      if (bad !== "") return workspaceFail(bad);
      if (i >= words.length || words[i] === "--") {
        return fail(`runs npm ${cmd} and names no script`);
      }
      ref.name = words[i] ?? "";
      i++;
      break;
    default:
      return fail(
        `runs ${quote("npm " + cmd)}, and only \`npm run\`, \`npm run-script\` and \`npm test\` are followed`,
      );
  }
  bad = options();
  if (bad !== "") return workspaceFail(bad);
  if (i < words.length) {
    if (words[i] !== "--") {
      return fail(
        `passes the argument ${quote(words[i] ?? "")} to npm without \`--\``,
      );
    }
    ref.extra = words.slice(i + 1);
  }
  return ref;
}

// --- splitting ---

// scriptSteps splits a package.json script into the words of its commands
// between top-level `&&`, with the quoting rules that test-chain discovery
// uses. It returns null when the script needs a shell for anything else, has
// an unterminated quote or an empty command next to `&&`.
export function scriptSteps(script: string): string[][] | null {
  const { steps, problem } = splitSteps(script);
  if (problem !== "") return null;
  return steps.map((st) => st.words);
}

// ChainStep is one command of a script: its words and its text.
export interface ChainStep {
  words: string[];
  text: string;
}

// splitSteps splits a script into the commands between top-level `&&`, with
// the quoting rules of a POSIX shell. It refuses everything else that needs
// a shell: other operators, command substitution and variable expansion
// outside single quotes. The problem is the text of the offending syntax,
// "quote" for an unterminated quote, "empty" for an empty command next to
// `&&`, and empty when the script is plain. A script without any command has
// no steps. It walks the script by code point, as Go walks []rune.
export function splitSteps(s: string): {
  steps: ChainStep[];
  problem: string;
  failedStep: string;
} {
  const steps: ChainStep[] = [];
  let cur = "";
  let words: string[] = [];
  let inWord = false;
  let start = 0;
  const flush = () => {
    if (inWord) {
      words.push(cur);
      cur = "";
      inWord = false;
    }
  };
  const rs = Array.from(s);
  const endStep = (end: number): boolean => {
    flush();
    const text = trimSpace(rs.slice(start, end).join(""));
    if (words.length === 0) return false;
    steps.push({ words, text });
    words = [];
    return true;
  };
  // fail ends the split with the problem. failedStep is the text of the step
  // the problem is in: from where the step began to the next `&&` after the
  // problem, or "" when there is no step to name.
  const fail = (problem: string, at: number) => {
    let end = rs.length;
    for (let j = at; j + 1 < rs.length; j++) {
      if (rs[j] === "&" && rs[j + 1] === "&") {
        end = j;
        break;
      }
    }
    const failedStep =
      problem === "empty" ? "" : trimSpace(rs.slice(start, end).join(""));
    return { steps: [], problem, failedStep };
  };
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i] ?? "";
    if (r === " " || r === "\t") {
      flush();
    } else if (r === "\n" || r === "\r") {
      return fail("a line break", i);
    } else if (r === "&" && rs[i + 1] === "&") {
      if (!endStep(i)) return fail("empty", i);
      i++;
      start = i + 1;
    } else if ("&|;<>()".includes(r)) {
      let op = r;
      if (rs[i + 1] === r && (r === "|" || r === ">" || r === "<")) op += r;
      return fail(op, i);
    } else if (r === "`" || r === "$") {
      return fail(r, i);
    } else if (r === "\\") {
      if (i + 1 < rs.length) {
        i++;
        cur += rs[i] ?? "";
      }
      inWord = true;
    } else if (r === "'") {
      const end = rs.indexOf("'", i + 1);
      if (end < 0) return fail("quote", i);
      cur += rs.slice(i + 1, end).join("");
      i = end;
      inWord = true;
    } else if (r === '"') {
      i++;
      let closed = false;
      for (; i < rs.length; i++) {
        let c = rs[i] ?? "";
        if (c === '"') {
          closed = true;
          break;
        }
        if (c === "`" || c === "$") return fail(c, i);
        if (
          c === "\\" &&
          i + 1 < rs.length &&
          '"\\'.includes(rs[i + 1] ?? "x")
        ) {
          i++;
          c = rs[i] ?? "";
        }
        cur += c;
      }
      if (!closed) return fail("quote", i);
      inWord = true;
    } else {
      cur += r;
      inWord = true;
    }
  }
  if (!endStep(rs.length) && steps.length > 0) return fail("empty", rs.length);
  return { steps, problem: "", failedStep: "" };
}
