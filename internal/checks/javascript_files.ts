// Which files are JavaScript for the Checks that read them with ESLint or
// with `node --check`: .js, .cjs and .mjs. One function, so that the combined
// ESLint run, syntax.parse, types.javascript and security.patterns select the
// same files.
import { ext } from "../gocompat/path.ts";

/** isJavaScript says whether a path (any folder part allowed) is a .js, .cjs or .mjs file. */
export function isJavaScript(rel: string): boolean {
  switch (ext(rel)) {
    case ".js":
    case ".cjs":
    case ".mjs":
      return true;
  }
  return false;
}

/**
 * isJavaScriptOrJsx is isJavaScript and also the .jsx files, which
 * dependency-cruiser reads (modules.cycles). The Checks that read files with
 * ESLint or `node --check` use isJavaScript.
 */
export function isJavaScriptOrJsx(rel: string): boolean {
  return isJavaScript(rel) || ext(rel) === ".jsx";
}
