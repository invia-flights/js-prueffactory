// Whether a package asks for ESLint's legacy mode: one of its scripts runs
// `eslint` with ESLINT_USE_FLAT_CONFIG=false in its environment (spec 18, L3).
// ESLint 9 reads a legacy config only with that variable, and a project that
// has one sets it in its own lint script. Nothing is executed: the scripts are
// read as test-chain discovery reads them (testchain.ts).
import { base } from "../gocompat/path.ts";
import {
  MaxScriptDepth,
  MaxScriptSteps,
  scriptSteps,
} from "../discovery/testchain.ts";
import { initCommandOf } from "../discovery/init_services.ts";
import { launchedProgram, skipEnvWords } from "../discovery/testcommand.ts";

/** legacyModeVariable is the variable that switches ESLint 9 to its legacy mode. */
export const legacyModeVariable = "ESLINT_USE_FLAT_CONFIG";

/** legacyModeSetting is the variable with the value that asks for legacy mode. */
export const legacyModeSetting = `${legacyModeVariable}=false`;

/**
 * maxWalkSteps is how many steps of scripts one package's walk reads at most.
 * The scripts are project text: a package.json whose scripts call each other
 * densely would otherwise cost work that grows with the number of paths. A
 * walk that runs out of steps ends with "not requested", the same answer as
 * for a script that needs a shell.
 */
export const maxWalkSteps = 20_000;

/** Visit is a script to read, with the value of the variable it inherits. */
interface Visit {
  readonly name: string;
  /** inherited is what the step that started the script set; undefined for nothing. */
  readonly inherited: string | undefined;
}

/**
 * legacyModeRequested says whether a script of the package runs `eslint` with
 * ESLINT_USE_FLAT_CONFIG=false: the variable in front of the command, after
 * `cross-env`, in front of an `npm run` whose script runs `eslint`, with
 * `npx eslint` or `npm exec eslint`. A script that needs a shell for anything
 * but `&&` (a pipe, `||`, a variable expansion) is not read, so a project
 * that writes its lint script like that does not ask for legacy mode here.
 *
 * The walk goes breadth-first from every script, follows `npm run` up to
 * MaxScriptDepth levels, reads a script with more than MaxScriptSteps steps
 * as none, and visits each (script, value of the variable) once: only the
 * value of ESLINT_USE_FLAT_CONFIG that a script inherits changes what it
 * finds. Together with maxWalkSteps this bounds the work by the size of the
 * scripts, however they call each other.
 */
export function legacyModeRequested(
  scripts: ReadonlyMap<string, string>,
): boolean {
  const parsed = new Map<string, string[][] | null>();
  const stepsOf = (name: string): string[][] | null => {
    if (!parsed.has(name)) {
      const steps = scriptSteps(scripts.get(name) ?? "");
      parsed.set(
        name,
        steps === null || steps.length > MaxScriptSteps ? null : steps,
      );
    }
    return parsed.get(name) ?? null;
  };
  const seen = new Set<string>();
  const visit = (name: string, inherited: string | undefined): Visit | null => {
    const key = `${name}\0${inherited ?? "\0"}`;
    if (seen.has(key)) {
      return null;
    }
    seen.add(key);
    return { name, inherited };
  };
  let level: Visit[] = [];
  for (const name of scripts.keys()) {
    const v = visit(name, undefined);
    if (v !== null) {
      level.push(v);
    }
  }
  let budget = maxWalkSteps;
  for (let depth = 0; depth <= MaxScriptDepth && level.length > 0; depth++) {
    const next: Visit[] = [];
    for (const { name, inherited } of level) {
      for (const words of stepsOf(name) ?? []) {
        budget--;
        if (budget < 0) {
          return false;
        }
        const env = new Map<string, string>();
        if (inherited !== undefined) {
          env.set(legacyModeVariable, inherited);
        }
        const start = skipEnvWords(words, 0, env);
        const program = words[launchedProgram(words, start) ?? start];
        if (
          program !== undefined &&
          base(program) === "eslint" &&
          env.get(legacyModeVariable) === "false"
        ) {
          return true;
        }
        const inner = initCommandOf(words.slice(start));
        if (inner?.kind === "npm-script" && scripts.has(inner.script)) {
          const v = visit(inner.script, env.get(legacyModeVariable));
          if (v !== null) {
            next.push(v);
          }
        }
      }
    }
    level = next;
  }
  return false;
}
