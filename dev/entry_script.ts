// The start-up guard of the development commands (dev/*/main.ts): a command
// runs only when Node runs its file, not when a test imports it.
// `import.meta.main` would say that, but Node added it in 24.2 and `engines`
// accepts 24.0 and 24.1, where it is undefined and a command would silently do
// nothing. ESLint rejects `import.meta.main`; use this instead.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * isEntryScript reports whether the module at moduleUrl (`import.meta.url`) is
 * the script Node was started with (`process.argv[1]`). Symbolic links on
 * either side are resolved; a path that does not exist is not the entry script.
 */
export function isEntryScript(
  moduleUrl: string,
  entry: string | undefined,
): boolean {
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entry);
  } catch {
    return false;
  }
}
