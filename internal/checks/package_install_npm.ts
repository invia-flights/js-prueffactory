// How npm's answer to an install maps to a status and a fault (Go:
// package_install_npm.go).
//
// The patterns run on npm's output the way RE2 runs them: a line starts only
// after "\n" (V8's multiline ^ also starts one after "\r", U+2028 and
// U+2029), and \S stops only at Go's ASCII spaces [\t\n\f\r ] (V8's \s is
// Unicode-wide and holds \v).
import { trimRight, trimSpace } from "../gocompat/strings.ts";
import {
  type ExecStatus,
  StatusBlocked,
  StatusCompleted,
  StatusInfrastructureError,
  StatusToolError,
} from "../resultset/types.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import { redacted, redactedLastBytes } from "./cut_redacted.ts";
import type { Redactor } from "../redact/redact.ts";
import { shownWord } from "./shown_text.ts";

/**
 * InstallVerdict is what npm's result of an install means for the Report. It
 * follows the install table of the spec: who is at fault decides between a
 * Gate (the project) and a status that is no Finding (the Run).
 */
export interface InstallVerdict {
  status: ExecStatus;
  reasonCode: ReasonCode | "";
  reason: string;
  /**
   * projectFault is true when the project's own files make the install
   * fail. The Check then reports a completed execution with a Gate Finding.
   */
  projectFault: boolean;
  /** rule, title and evidence describe the Gate Finding of a project fault. */
  rule: string;
  title: string;
  evidence: string;
  /** npmCode is the error code npm printed, such as EUSAGE or E401. */
  npmCode: string;
  /**
   * script is the command of the lifecycle script npm says failed, as npm
   * printed it ("" when npm named none). It is project text.
   */
  script: string;
  /**
   * scriptOutput is the last lines the failed script wrote, without the lines
   * npm wrote. It is project text, and only a failed script has any.
   */
  scriptOutput: string;
}

/** npmCodeText is the text of npm's code line, after the prefix. */
const npmCodeText = /^code ([^\t\n\f\r ]+)/;

/** npmErrorLine matches a line npm prints for an error, with its prefix. */
const npmErrorLine = /^npm (?:error|ERR!) ?([^\n]*)$/;

/** registryUnreachable are npm error codes of connection problems. */
const registryUnreachable = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "EPIPE",
  "FETCH_ERROR",
  "ERR_SOCKET_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const serverError = /^E5[0-9]{2}$/;
const numericExit = /^[0-9]+$/;

/**
 * projectCodes are further npm error codes that come from the project's own
 * files: an unresolvable peer dependency tree, an integrity mismatch against
 * the lockfile, an unsupported platform or engine, a bad package name.
 */
const projectCodes = new Set([
  "ERESOLVE",
  "EINTEGRITY",
  "EBADPLATFORM",
  "EBADENGINE",
  "EINVALIDPACKAGENAME",
  "EINVALIDTAGNAME",
  "EBADSEMVER",
  "EUNSUPPORTEDPROTOCOL",
  "ENOLOCK",
  "EOVERRIDE",
]);

/**
 * InstallOutput is the part of a container's answer that classifyInstall reads
 * besides stderr, and what it needs to know about the container.
 */
export interface InstallOutput {
  /** stdout is what npm and the scripts wrote to standard output. */
  stdout?: string;
  /**
   * packageDir is the folder of the package in the container, such as /work.
   * npm names the folder of a failed script in its closing error block. ""
   * says that the folder is not known.
   */
  packageDir?: string;
}

/**
 * classifyInstall maps the result of `npm ci` or `npm install` to a verdict.
 * It reads the error code from npm's closing error block, the last block of
 * npm error lines on stderr, which npm writes itself after every script ended.
 * Text a script printed decides nothing: a line that looks like npm's code
 * line before the closing block is the script's, and so is all of stdout.
 * It never accuses the project of something it cannot tell either: an unknown
 * failure is a tool_error and no Gate.
 */
export function classifyInstall(
  redactor: Redactor,
  exitCode: number,
  oomKilled: boolean,
  stderr: string,
  out: InstallOutput = {},
): InstallVerdict {
  const v: InstallVerdict = {
    status: StatusCompleted,
    reasonCode: "",
    reason: "",
    projectFault: false,
    rule: "",
    title: "",
    evidence: "",
    npmCode: "",
    script: "",
    scriptOutput: "",
  };
  if (exitCode === 0 && !oomKilled) {
    return v;
  }
  // Redacted whole, before npm's error lines are picked and cut.
  stderr = redacted(redactor, stderr);
  const stdout = redacted(redactor, out.stdout ?? "");
  if (oomKilled) {
    v.status = StatusInfrastructureError;
    v.reasonCode = "install_out_of_memory";
    v.reason =
      "the install container ran out of memory (limit 4 GB) and was stopped";
    return v;
  }
  const block = closingBlock(stderr);
  const blockText = block.join("\n");
  const code = codeOf(block);
  const evidence = npmErrorSummary(block);
  v.npmCode = code;
  v.evidence = evidence;
  const projectFault = (rule: string, title: string): void => {
    v.projectFault = true;
    v.rule = rule;
    v.title = title;
  };

  if (namesScriptOfFolder(block, out.packageDir ?? "")) {
    // npm says that a command failed in the folder of the package itself: the
    // project's own script. Whatever code npm shows, and whatever the script
    // printed, this is the project's fault.
    projectFault(
      "lifecycle-script-failed",
      "A lifecycle script failed during the install",
    );
  } else if (
    code === "E401" ||
    code === "E403" ||
    blockText.includes("Failed to replace env in config")
  ) {
    v.status = StatusBlocked;
    v.reasonCode = "missing_registry_credentials";
    v.reason = `a registry refused the install with HTTP ${httpStatusOf(code, block)}. js-prueffactory passes no credentials except those in the project's own .npmrc.`;
  } else if (registryUnreachable.has(code) || serverError.test(code)) {
    v.status = StatusInfrastructureError;
    v.reasonCode = "registry_unreachable";
    v.reason = `npm could not reach the registry (${code}). Its lines are in the npm log of the install.`;
  } else if (code === "EUSAGE" && lockfileProblem(blockText)) {
    projectFault(
      "lockfile-out-of-sync",
      "The lockfile does not match package.json",
    );
    if (blockText.includes("existing package-lock.json")) {
      v.rule = "lockfile-invalid";
      v.title = "The lockfile cannot be used by npm ci";
    }
  } else if (code === "EJSONPARSE") {
    projectFault(
      "lockfile-invalid",
      "package.json or the lockfile is not valid JSON",
    );
  } else if (code === "ETARGET" || code === "E404") {
    projectFault(
      "version-not-found",
      "A dependency version cannot be resolved",
    );
  } else if (code === "ELIFECYCLE" || numericExit.test(code)) {
    projectFault(
      "lifecycle-script-failed",
      "A lifecycle script failed during the install",
    );
  } else if (projectCodes.has(code)) {
    projectFault(
      "install-failed",
      "npm cannot install the dependencies of this package",
    );
  } else {
    v.status = StatusToolError;
    v.reasonCode = "npm_failed";
    v.reason = `npm exited with ${String(exitCode)} and ${code === "" ? "no error code" : `the error code ${shownWord(code, "code")}`}, which js-prueffactory does not recognize. Its lines are in the npm log of the install.`;
  }
  if (v.projectFault) {
    v.status = StatusCompleted;
    v.reason = `npm failed with ${shownCode(code)}. Its lines are in the Evidence of the Finding.`;
    if (v.rule === "lifecycle-script-failed") {
      v.script = scriptOf(evidence);
      v.scriptOutput = scriptOutputOf(redactor, stderr + "\n" + stdout);
    }
  }
  return v;
}

/**
 * classifyLifecycleScripts maps the result of the second step of an install,
 * the lifecycle scripts, to a verdict. What fails there is code of the
 * project or of its dependencies, so a failure npm gives no code that
 * classifyInstall knows is the project's fault: a script failed. A code that
 * classifyInstall knows, such as a refused registry login of a script that
 * calls npm, keeps its meaning. The out-of-memory stop is the Run's.
 *
 * `npm run` writes no error block of its own when a script of the root package
 * fails: all that is on stderr is what the script printed, which may look like
 * anything. The command of the step prints rootScriptFailedMarker and the name
 * of the event after such a failure, and that line, which only the shell of the
 * step writes after the script ended, makes the failure the project's whatever
 * the script printed.
 */
export function classifyLifecycleScripts(
  redactor: Redactor,
  exitCode: number,
  oomKilled: boolean,
  stderr: string,
  out: InstallOutput = {},
): InstallVerdict {
  const event = exitCode !== 0 && !oomKilled ? failedRootEvent(stderr) : "";
  const v =
    event === ""
      ? classifyInstall(redactor, exitCode, oomKilled, stderr, out)
      : rootScriptVerdict();
  if (event === "" && v.status !== StatusToolError) {
    return v;
  }
  v.status = StatusCompleted;
  v.reasonCode = "";
  v.projectFault = true;
  v.rule = "lifecycle-script-failed";
  v.title = "A lifecycle script failed during the install";
  // The marker is the tool's line, not the script's.
  const output = redacted(
    redactor,
    withoutMarker(stderr) + "\n" + (out.stdout ?? ""),
  );
  if (v.evidence === "") {
    v.evidence = outputTail(redactor, output);
  }
  v.reason = `a lifecycle script failed with exit code ${String(exitCode)}. Its lines are in the Evidence of the Finding.`;
  // classifyInstall fills the script and its output only for the codes it
  // calls a lifecycle failure; this verdict was rebranded from another one.
  // The script of a failed root event is the event.
  v.script = event !== "" ? event : scriptOf(v.evidence);
  v.scriptOutput = scriptOutputOf(redactor, output);
  return v;
}

/**
 * rootInstallEvents are the scripts of the root package that `npm install` and
 * `npm ci` run after the dependencies are in place, in npm's order.
 */
export const rootInstallEvents = [
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
];

/**
 * rootScriptFailedMarker starts the line that the command of the lifecycle
 * step writes to stderr when a script of the root package failed. The name of
 * the event follows after one space.
 */
export const rootScriptFailedMarker = "@@JSPF-ROOT-SCRIPT-FAILED@@";

/** failedRootEvent is the event the marker line of stderr names, or "". */
function failedRootEvent(stderr: string): string {
  let event = "";
  for (const line of stderr.split("\n")) {
    const l = trimRight(line, "\r");
    if (l.startsWith(rootScriptFailedMarker + " ")) {
      const e = l.slice(rootScriptFailedMarker.length + 1);
      if (rootInstallEvents.includes(e)) {
        event = e;
      }
    }
  }
  return event;
}

/** withoutMarker is stderr without the marker lines. */
function withoutMarker(stderr: string): string {
  return stderr
    .split("\n")
    .filter((l) => !l.startsWith(rootScriptFailedMarker + " "))
    .join("\n");
}

/** rootScriptVerdict is the verdict of a failed script of the root package. */
function rootScriptVerdict(): InstallVerdict {
  return {
    status: StatusCompleted,
    reasonCode: "",
    reason: "",
    projectFault: true,
    rule: "lifecycle-script-failed",
    title: "A lifecycle script failed during the install",
    evidence: "",
    npmCode: "",
    script: "",
    scriptOutput: "",
  };
}

/**
 * closingBlock is the text of the lines of npm's closing error block: the last
 * run of lines of the form "npm error ..." in what npm wrote to stderr, from
 * its last code line on. npm writes the block itself after every script ended,
 * and a script that wrote such lines wrote them before it. The lines are
 * without their prefix.
 */
export function closingBlock(stderr: string): string[] {
  let run: string[] = [];
  let last: string[] = [];
  for (const line of stderr.split("\n")) {
    const m = npmErrorLine.exec(trimRight(line, "\r"));
    if (m === null) {
      if (run.length > 0) {
        last = run;
        run = [];
      }
      continue;
    }
    run.push(m[1] ?? "");
  }
  if (run.length > 0) {
    last = run;
  }
  let start = 0;
  last.forEach((l, i) => {
    if (npmCodeText.test(l)) {
      start = i;
    }
  });
  return last.slice(start);
}

/** codeOf is the error code in the code line of the closing block, or "". */
function codeOf(block: readonly string[]): string {
  for (const l of block) {
    const m = npmCodeText.exec(l);
    if (m?.[1] !== undefined) {
      return m[1];
    }
  }
  return "";
}

/**
 * namesScriptOfFolder says whether the closing block names a command that
 * failed in the folder dir: the lines "path <dir>" and "command failed" are
 * npm's, and npm writes them for a failed lifecycle script.
 */
function namesScriptOfFolder(block: readonly string[], dir: string): boolean {
  return (
    dir !== "" &&
    block.some((l) => trimSpace(l) === "command failed") &&
    block.some((l) => l.startsWith("path ") && trimSpace(l.slice(5)) === dir)
  );
}

/** outputTail is the last lines of a script's output, without empty ones. */
function outputTail(redactor: Redactor, output: string): string {
  const lines = output
    .split("\n")
    .map((l) => trimSpace(l))
    .filter((l) => l !== "");
  return redactedLastBytes(redactor, lines.slice(-10).join("\n"), 2000);
}

/** orUnknown names an npm error code, or says that there was none. */
export function orUnknown(code: string): string {
  return code === "" ? "an unknown error" : code;
}

/**
 * shownCode is an npm error code as a trusted field may show it: npm's codes
 * are words such as ELIFECYCLE and E404, and a code of any other shape
 * (what a script or a project made npm print) is replaced.
 */
export function shownCode(code: string): string {
  return code === "" ? "an unknown error" : shownWord(code, "code");
}

/**
 * scriptOf is the command of the failed lifecycle script as npm names it in
 * its "command" line (`command sh -c node build.js`), or "" when it did not.
 */
function scriptOf(evidence: string): string {
  for (const l of evidence.split("\n")) {
    if (!l.startsWith("command ") || l === "command failed") {
      continue;
    }
    const command = trimSpace(l.slice("command ".length));
    return command.startsWith("sh -c ")
      ? trimSpace(command.slice("sh -c ".length))
      : command;
  }
  return "";
}

/** The lines npm itself writes into its output. */
const npmOwnLine =
  /^npm (?:error|ERR!|http|warn|notice|timing|info|verbose|sill) ?/;
/** maxScriptOutput is the most of a failed script's output that the Evidence holds. */
const maxScriptOutput = 2000;

/**
 * scriptOutputOf is the end of what the failed script wrote: the last lines
 * of npm's output that are not npm's own and not empty.
 */
function scriptOutputOf(redactor: Redactor, output: string): string {
  const lines: string[] = [];
  for (const l of output.split("\n")) {
    const t = trimRight(l, "\r");
    if (trimSpace(t) !== "" && !npmOwnLine.test(t)) {
      lines.push(t);
    }
  }
  return redactedLastBytes(
    redactor,
    lines.slice(-20).join("\n"),
    maxScriptOutput,
  );
}

/**
 * lockfileProblem is true for the two EUSAGE messages of `npm ci` about the
 * lockfile: out of sync with package.json, or missing or unreadable.
 */
function lockfileProblem(output: string): boolean {
  return (
    output.includes("in sync") || output.includes("existing package-lock.json")
  );
}

const httpStatus = /^(40[13]) /;

function httpStatusOf(code: string, block: readonly string[]): string {
  for (const l of block) {
    const m = httpStatus.exec(l);
    if (m?.[1] !== undefined) {
      return m[1];
    }
  }
  if (code.length === 4 && code.startsWith("E4")) {
    return code.slice(1);
  }
  return "401 or 403";
}

/**
 * npmErrorSummary keeps the lines of npm's closing error block, without the
 * empty ones and without the usage text that follows an EUSAGE message.
 */
function npmErrorSummary(block: readonly string[]): string {
  const lines: string[] = [];
  for (const l of block) {
    const text = trimSpace(l);
    if (text === "Clean install a project" || text === "Usage:") {
      break;
    }
    if (text === "" || text.startsWith("A complete log of this run")) {
      continue;
    }
    lines.push(text);
    if (lines.length === 40) {
      break;
    }
  }
  return lines.join("\n");
}

/** isCodeLine says whether an evidence line only names the error code. */
function isCodeLine(l: string): boolean {
  return (
    l.startsWith("code ") || l.startsWith("syscall ") || l.startsWith("errno ")
  );
}

/**
 * detailLines joins the first n lines of the evidence that say what went
 * wrong, leaving out the lines that only name the error code.
 */
export function detailLines(evidence: string, n: number): string {
  const out: string[] = [];
  for (const l of evidence.split("\n")) {
    if (isCodeLine(l)) {
      continue;
    }
    out.push(l);
    if (out.length === n) {
      break;
    }
  }
  return out.join(" ");
}
