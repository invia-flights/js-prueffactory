// What ESLint's exit code 2 means (spec 18, findings L4 and L5). ESLint ends
// with 2 for a configuration it cannot load, for a run with no file to lint,
// for a rule or parser that crashed while it linted a file, and for errors of
// its own. Only the first is a defect of the project's configuration, so the
// Check reads ESLint's stderr against a closed list of ESLint's own messages
// and blames the project only for a message of the list. The list is kept for
// the three majors the tool meets, each with a sample recorded from a real
// ESLint in internal/checks/testdata/eslint (the version is in the name of the
// file). A text that no entry matches is no answer of the project: the Check
// reports a problem of the tool.
//
// ESLint prints a banner first: an empty line, "Oops! Something went wrong!
// :(", an empty line, "ESLint: <version>" and an empty line. The message is
// what follows, and its first line is the one the Gate shows. What the
// project's configuration printed to stderr before ESLint failed stands
// before the banner and is the project's text, not ESLint's: only the lines
// after the last banner are read, and stderr without a banner is unrecognized
// (every sample in testdata/eslint has one).

/** ESLintExit2 is the cause of an exit code 2. */
export type ESLintExit2 =
  /** the configuration cannot be loaded; line is the first line of ESLint's message */
  | { readonly cause: "config"; readonly line: string }
  /** every file is ignored or no file matches the pattern */
  | { readonly cause: "no_files" }
  /** a rule or parser threw while linting file; rule is "" when ESLint named none */
  | { readonly cause: "crashed"; readonly rule: string; readonly file: string }
  /** no entry of the list matches */
  | { readonly cause: "unrecognized" };

/** isVersionLine says whether a line is ESLint's "ESLint: 9.39.5" line. */
export function isVersionLine(line: string): boolean {
  return (
    line.startsWith("ESLint: ") && !line.slice("ESLint: ".length).includes(" ")
  );
}

/**
 * messageLines are the lines of ESLint's message: the lines after the last
 * banner (the "Oops!" line followed by the version line), not empty, each
 * without its surrounding space. Stderr without a banner has no message.
 */
export function messageLines(stderr: string): string[] {
  const lines = stderr.split("\n").map((raw) => raw.trim());
  let after = -1;
  let previous = "";
  for (const [i, line] of lines.entries()) {
    if (line === "") {
      continue;
    }
    if (previous.startsWith("Oops!") && isVersionLine(line)) {
      after = i + 1;
    }
    previous = line;
  }
  return after < 0 ? [] : lines.slice(after).filter((line) => line !== "");
}

const crashMarker = "Occurred while linting ";

// The messages ESLint prints when no file is left to lint.
//   9 and 10: You are linting ".", but all of the files matching the glob pattern "." are ignored.
//             No files matching the pattern "src/*.js" were found.
//   8:        No files matching the pattern "." were found.
//             All files matched by 'x.js' are ignored.
const noFilesStarts = [
  'You are linting "',
  "No files matching ",
  "All files matched by '",
];

// What ESLint prints, at the start of its message, for a configuration that
// cannot be loaded (after the name of an error class and its code, when the
// line has them: "TypeError: Config (unnamed): ...").
const configStarts = [
  "Config (", // 9, 10: a config object that fails ESLint's validation
  'Key "', // 9, 10: a key of a config object that fails validation
  "Unexpected key ", // 9, 10: a key the config object does not have
  "Unexpected non-object config", // 9, 10
  "A configuration object specifies rule ", // 9, 10: a plugin that the config does not define
  "Configuration for rule ", // 8, 9, 10: a rule option that fails validation
  "Cannot find module ", // a config, plugin or shared config Node cannot resolve
  "Cannot find package ",
  "Cannot read config file", // 8: a config file that does not parse
  "Failed to read JSON file at ", // 8
  "ESLint couldn't find the plugin ", // 8
  "ESLint couldn't find the config ", // 8: extends names a config that is not there
  "ESLint couldn't find an eslint.config", // 9, 10: no flat config
  "ESLint couldn't find a configuration file", // 8
  "Could not find config file", // 9, 10
  ".eslintrc", // 8: "Error: .eslintrc.json:" before the validation text
];

// The codes Node gives to errors of loading a module.
const moduleLoadCodes = [
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_REQUIRE_ESM",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_INVALID_PACKAGE_CONFIG",
];

/** errorHead splits "TypeError [CODE]: text" into its class, code and text. */
function errorHead(line: string): {
  cls: string;
  code: string;
  text: string;
} | null {
  const at = line.indexOf(": ");
  if (at < 0) {
    return null;
  }
  const head = line.slice(0, at);
  const open = head.indexOf(" [");
  const cls = open < 0 ? head : head.slice(0, open);
  const code = open < 0 || !head.endsWith("]") ? "" : head.slice(open + 2, -1);
  if (!cls.endsWith("Error") || cls.includes(" ")) {
    return null;
  }
  return { cls, code, text: line.slice(at + 2) };
}

/**
 * stackNamesConfigFile says whether a stack frame of ESLint's message is in a
 * configuration file. A configuration that throws while ESLint loads it is a
 * configuration that cannot be loaded, whatever it throws.
 */
function stackNamesConfigFile(lines: readonly string[]): boolean {
  for (const line of lines) {
    if (
      line.startsWith("at ") &&
      (line.includes("/eslint.config.") || line.includes("/.eslintrc"))
    ) {
      return true;
    }
  }
  return false;
}

/** configLoadFailed says whether ESLint's message, its first line and all its lines, is about a configuration it could not load. */
function configLoadFailed(first: string, lines: readonly string[]): boolean {
  const e = errorHead(first);
  if (e !== null) {
    if (e.cls === "SyntaxError" || moduleLoadCodes.includes(e.code)) {
      return true;
    }
    if (configStarts.some((s) => e.text.startsWith(s))) {
      return true;
    }
  }
  if (configStarts.some((s) => first.startsWith(s))) {
    return true;
  }
  return stackNamesConfigFile(lines);
}

/** crash reads the file and the rule that ESLint names after a crash, or null when it names no crash. */
function crash(lines: readonly string[]): ESLintExit2 | null {
  let file = "";
  let rule = "";
  let found = false;
  for (const line of lines) {
    if (line.startsWith(crashMarker)) {
      found = true;
      file = line.slice(crashMarker.length);
      // ESLint adds the line of the file: "/work/src/index.js:1".
      const colon = file.lastIndexOf(":");
      if (colon > 0 && /^\d+$/.test(file.slice(colon + 1))) {
        file = file.slice(0, colon);
      }
    } else if (found && line.startsWith('Rule: "') && line.endsWith('"')) {
      rule = line.slice('Rule: "'.length, -1);
    }
  }
  return found ? { cause: "crashed", rule, file } : null;
}

/** classifyESLintExit2 tells the causes of ESLint's exit code 2 apart by what it printed on stderr. */
export function classifyESLintExit2(stderr: string): ESLintExit2 {
  const lines = messageLines(stderr);
  const crashed = crash(lines);
  if (crashed !== null) {
    return crashed;
  }
  const first = lines[0];
  if (first === undefined) {
    return { cause: "unrecognized" };
  }
  if (noFilesStarts.some((s) => first.startsWith(s))) {
    return { cause: "no_files" };
  }
  if (configLoadFailed(first, lines)) {
    return { cause: "config", line: first };
  }
  return { cause: "unrecognized" };
}
