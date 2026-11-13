// Whether a package asks for ESLint's legacy mode: one of its scripts runs
// `eslint` with ESLINT_USE_FLAT_CONFIG=false in its environment (spec 18, L3).
// ESLint 9 reads a legacy config only with that variable, and a project that
// has one sets it in its own lint script. Nothing is executed: the scripts are
// read as test-chain discovery reads them (testchain.ts).
import { base } from "../gocompat/path.ts";
import { MaxScriptDepth, scriptSteps } from "../discovery/testchain.ts";
import { initCommandOf } from "../discovery/init_services.ts";
import { launchedProgram, skipEnvWords } from "../discovery/testcommand.ts";

/** legacyModeVariable is the variable that switches ESLint 9 to its legacy mode. */
export const legacyModeVariable = "ESLINT_USE_FLAT_CONFIG";

/** legacyModeSetting is the variable with the value that asks for legacy mode. */
export const legacyModeSetting = `${legacyModeVariable}=false`;

/**
 * legacyModeRequested says whether a script of the package runs `eslint` with
 * ESLINT_USE_FLAT_CONFIG=false: the variable in front of the command, after
 * `cross-env`, in front of an `npm run` whose script runs `eslint`, with
 * `npx eslint` or `npm exec eslint`. A script that needs a shell for anything
 * but `&&` (a pipe, `||`, a variable expansion) is not read, so a project
 * that writes its lint script like that does not ask for legacy mode here.
 */
export function legacyModeRequested(
  scripts: ReadonlyMap<string, string>,
): boolean {
  for (const name of scripts.keys()) {
    if (setsLegacyMode(name, scripts, new Map(), [name])) {
      return true;
    }
  }
  return false;
}

/**
 * setsLegacyMode follows one script. inherited is the environment that the
 * `npm run` step that started it set, stack the scripts being followed.
 */
function setsLegacyMode(
  name: string,
  scripts: ReadonlyMap<string, string>,
  inherited: ReadonlyMap<string, string>,
  stack: readonly string[],
): boolean {
  const steps = scriptSteps(scripts.get(name) ?? "");
  if (steps === null) {
    return false;
  }
  for (const words of steps) {
    const env = new Map(inherited);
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
    if (
      inner?.kind === "npm-script" &&
      stack.length <= MaxScriptDepth &&
      !stack.includes(inner.script) &&
      scripts.has(inner.script) &&
      setsLegacyMode(inner.script, scripts, env, [...stack, inner.script])
    ) {
      return true;
    }
  }
  return false;
}
