// What quality.unused tells about an error of Knip: the first error line of
// its stderr, and the config file that Knip could not load (spec 19, ticket
// 14; finding Q4). The text is the project's or the tool's, so it is redacted
// as a whole before a line is taken, and the line goes into a Report only as
// a code span of at most 300 bytes.
import { clean, isAbs, join } from "../gocompat/path.ts";
import { goString } from "../gocompat/utf8.ts";
import type { Input } from "./input.ts";
import { workPath } from "./package_install.ts";
import { redactedQuotedTitle, redacted } from "./cut_redacted.ts";
import { shownPath } from "./shown_text.ts";

/** knipErrorLineBytes is the most of Knip's error line that a reason or a Limitation shows, the code span's delimiters included. */
export const knipErrorLineBytes = 300;

/** configLoadPrefix starts the line in which Knip names a config file that failed to load. */
const configLoadPrefix = "ERROR: Error loading ";

/** KnipErrorText is what a reader of a Knip run's streams learns. */
export interface KnipErrorText {
  /** line is Knip's first error line as a code span, or "" when it printed no text. */
  line: string;
  /** configFile is the config file that Knip says it could not load, as shown text relative to the project, or "" when it names none. */
  configFile: string;
}

/**
 * eachLine walks the lines of a text without splitting all of it. The walk
 * ends when the callback returns true.
 */
function eachLine(text: string, visit: (line: string) => boolean): void {
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) {
      end = text.length;
    }
    if (visit(text.slice(start, end).replace(/\r$/, ""))) {
      return;
    }
    start = end + 1;
  }
}

/**
 * knipLoadedFile is the config file of a line like `ERROR: Error loading
 * .mocharc.js (config boom)` or `ERROR: Error loading /work/knip.js`, as the
 * project's relative path. packagePath is the package's path in the project
 * and workDir the package's folder in the container. A name that leaves the
 * package, or that is no path that is safe to show, is a placeholder.
 */
function knipLoadedFile(
  rest: string,
  packagePath: string,
  workDir: string,
): string {
  const paren = rest.indexOf(" (");
  let file = (paren < 0 ? rest : rest.slice(0, paren)).trim();
  if (file.startsWith(workDir + "/")) {
    file = file.slice(workDir.length + 1);
  }
  file = clean(file);
  if (file === "" || isAbs(file) || file.startsWith("..")) {
    return shownPath("");
  }
  return shownPath(join(packagePath, file));
}

/**
 * knipErrorText reads Knip's streams after a run. The first error line is
 * the line of a config file that failed to load when stderr has one, else the
 * first line of stderr that starts with "error", else its first line with any
 * text, else the first line of stdout.
 */
export function knipErrorText(
  input: Input,
  stderr: Uint8Array,
  stdout: Uint8Array,
): KnipErrorText {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("quality.unused runs in a package Context");
  }
  const redactor = input.redactor;
  const packagePath = pkg.path;
  const workDir = workPath(pkg);
  const err = redacted(redactor, goString(stderr));
  const seen: {
    loading?: string;
    errorLine?: string;
    anyLine?: string;
  } = {};
  eachLine(err, (line) => {
    if (line.startsWith(configLoadPrefix)) {
      seen.loading = line;
      return true;
    }
    const t = line.trim();
    if (t === "") {
      return false;
    }
    seen.anyLine ??= line;
    if (seen.errorLine === undefined && t.toLowerCase().startsWith("error")) {
      seen.errorLine = line;
    }
    return false;
  });
  const shown = (l: string): string =>
    redactedQuotedTitle(redactor, l, knipErrorLineBytes);
  if (seen.loading !== undefined) {
    return {
      line: shown(seen.loading),
      configFile: knipLoadedFile(
        seen.loading.slice(configLoadPrefix.length),
        packagePath,
        workDir,
      ),
    };
  }
  const chosen = seen.errorLine ?? seen.anyLine;
  if (chosen !== undefined) {
    return { line: shown(chosen), configFile: "" };
  }
  const out: { first?: string } = {};
  eachLine(redacted(redactor, goString(stdout)), (line) => {
    if (line.trim() === "") {
      return false;
    }
    out.first = line;
    return true;
  });
  return {
    line: out.first === undefined ? "" : shown(out.first),
    configFile: "",
  };
}
