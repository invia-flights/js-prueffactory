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
 * maxWalkWords is how many words of steps one package's walk reads at most;
 * a step costs its words, and at least one. The scripts are project text: a
 * package.json whose scripts call each other densely, or whose steps are very
 * long, would otherwise cost work that grows with the number of paths or
 * with the size of every step. A walk that runs out of words ends with "not
 * requested" and "not decided": the Check says so in a Limitation
 * (eslint_legacy_mode_not_decided).
 */
export const maxWalkWords = 100_000;

/**
 * Inherited is what a script inherits of the variable: "false" (legacy mode),
 * "other" (any other value) or undefined (not set). Nothing else about the
 * value changes what a script finds.
 */
type Inherited = "false" | "other" | undefined;

/** inheritedOf reduces the value a step passes on to the class that matters. */
function inheritedOf(value: string | undefined): Inherited {
  if (value === undefined) {
    return undefined;
  }
  return value === "false" ? "false" : "other";
}

/** Visit is a script to read, with the value of the variable it inherits. */
interface Visit {
  readonly name: string;
  readonly inherited: Inherited;
}

/** LegacyModeWalk is what the walk of a package's scripts found. */
export interface LegacyModeWalk {
  /** a script runs eslint with ESLINT_USE_FLAT_CONFIG=false */
  readonly requested: boolean;
  /** false when the budget of words ran out before the walk was done and found nothing */
  readonly decided: boolean;
  /** how many words of steps the walk charged (at most maxWalkWords) */
  readonly words: number;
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
 * as none, and visits each script at most three times, once for each class of
 * the value of the variable it inherits (false, another value, none): only
 * whether it is false changes what a script finds. Every step costs its words
 * of maxWalkWords, so the work is bounded by the size of the scripts, however
 * they call each other and however long their steps are.
 */
export function legacyModeRequested(
  scripts: ReadonlyMap<string, string>,
): LegacyModeWalk {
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
  const visit = (name: string, inherited: Inherited): Visit | null => {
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
  let budget = maxWalkWords;
  const walk = (requested: boolean, decided = true): LegacyModeWalk => ({
    requested,
    decided,
    words: maxWalkWords - Math.max(0, budget),
  });
  for (let depth = 0; depth <= MaxScriptDepth && level.length > 0; depth++) {
    const next: Visit[] = [];
    for (const { name, inherited } of level) {
      for (const words of stepsOf(name) ?? []) {
        budget -= Math.max(1, words.length);
        if (budget < 0) {
          return walk(false, false);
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
          return walk(true);
        }
        const inner = initCommandOf(words.slice(start));
        if (inner?.kind === "npm-script" && scripts.has(inner.script)) {
          const v = visit(
            inner.script,
            inheritedOf(env.get(legacyModeVariable)),
          );
          if (v !== null) {
            next.push(v);
          }
        }
      }
    }
    level = next;
  }
  return walk(false);
}
