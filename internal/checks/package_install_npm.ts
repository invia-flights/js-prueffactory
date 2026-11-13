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
  StatusUnsupported,
} from "../resultset/types.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";
import { redacted, redactedLastBytes } from "./cut_redacted.ts";
import type { Redactor } from "../redact/redact.ts";
import { shownPackage, shownURL, shownWord } from "./shown_text.ts";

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
   * dependency is the name of the dependency whose script npm says failed, as
   * the folder name in npm's closing block gives it ("" when the failed script
   * is not a dependency's). It is project text.
   */
  dependency: string;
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
  /**
   * registry says which registry hosts the project's own files send a package
   * to. It is read only when npm answered 404.
   */
  registry?: RegistryFacts;
}

/**
 * RegistryFacts is what the project's files say about registries: its .npmrc
 * and the resolved addresses of its lockfile.
 */
export interface RegistryFacts {
  /**
   * hostsFor returns the hosts, lower case and with a port if one is given,
   * that the files send the package name to: the registry of the .npmrc that
   * applies to it and the hosts of the lockfile's resolved addresses for it.
   */
  hostsFor(name: string): readonly string[];
}

/** publicRegistryHosts are the hosts of the public npm registry. */
const publicRegistryHosts = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
]);

/** isPublicRegistryHost says whether a host is the public npm registry. */
export function isPublicRegistryHost(host: string): boolean {
  return publicRegistryHosts.has(host.toLowerCase());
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
    dependency: "",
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
  const block = closingBlock(stderr, out.packageDir ?? "");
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
  // A registry answers 404, not 401, for a private package when the request
  // carries no credentials, so a 404 may be a refusal.
  const privateNotFound = code === "E404" ? notFoundReason(block, out) : null;

  if (namesScriptOfFolder(block, out.packageDir ?? "")) {
    // npm says that a command failed in the folder of the package itself: the
    // project's own script. Whatever code npm shows, and whatever the script
    // printed, this is the project's fault.
    projectFault(
      "lifecycle-script-failed",
      "A lifecycle script failed during the install",
    );
  } else if (dependencyOf(block, out.packageDir ?? "") !== "") {
    // npm says that a command failed in the folder of a dependency. What the
    // script printed says why: a tool the Run's image lacks, a download that
    // failed for the network, or a failure of the script itself.
    dependencyVerdict(
      v,
      dependencyOf(block, out.packageDir ?? ""),
      scriptOutputInBlock(block),
      projectFault,
    );
  } else if (
    code === "E401" ||
    code === "E403" ||
    blockText.includes("Failed to replace env in config")
  ) {
    v.status = StatusBlocked;
    v.reasonCode = "missing_registry_credentials";
    v.reason = `a registry refused the install with HTTP ${httpStatusOf(code, block)}. js-prueffactory passes no credentials except those in the project's own .npmrc.`;
  } else if (privateNotFound !== null) {
    v.status = StatusBlocked;
    v.reasonCode = "missing_registry_credentials";
    v.reason = privateNotFound;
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

/** notFoundLine starts the line of npm's closing block that names the address that answered 404. */
const notFoundLine = "404 Not Found - GET ";
/** notFoundResource starts the line that names the package and its specifier. */
const notFoundResource = "404  The requested resource '";

/**
 * notFoundReason is the reason of a `blocked` install for a 404 that a registry
 * may have answered because the request carried no credentials, or null when
 * the 404 is the project's: an unscoped package of the public registry. A
 * scoped package, an address that is not the public registry's in npm's own
 * lines and a registry other than the public one in the project's .npmrc or
 * lockfile for the package make it blocked.
 */
function notFoundReason(
  block: readonly string[],
  out: InstallOutput,
): string | null {
  const { name, host } = notFoundOf(block);
  const hosts = [
    host,
    ...(name === "" ? [] : (out.registry?.hostsFor(name) ?? [])),
  ];
  const other = hosts.find((h) => h !== "" && !isPublicRegistryHost(h));
  if (!name.startsWith("@") && other === undefined) {
    return null;
  }
  const what = name === "" ? "a package" : `the package ${shownPackage(name)}`;
  const from =
    other === undefined
      ? ""
      : ` from the registry ${shownURL(other, "registry host")}`;
  return `npm got HTTP 404 for ${what}${from}: a registry answers 404 for a private package when the request carries no credentials. js-prueffactory passes no credentials except those in the project's own .npmrc.`;
}

/**
 * notFoundOf is the package name and the registry host that npm's closing
 * block of a 404 names, "" for what it does not name. Both are project text.
 */
function notFoundOf(block: readonly string[]): { name: string; host: string } {
  let name = "";
  let host = "";
  for (const l of block) {
    if (l.startsWith(notFoundLine)) {
      const url = l.slice(notFoundLine.length).split(/[\t\n\f\r ]/, 1)[0] ?? "";
      try {
        host = new URL(url).host;
      } catch {
        host = "";
      }
    } else if (l.startsWith(notFoundResource)) {
      const rest = l.slice(notFoundResource.length);
      const end = rest.indexOf("' could not be found");
      const spec = end < 0 ? rest : rest.slice(0, end);
      const at = spec.indexOf("@", 1);
      name = at < 0 ? spec : spec.slice(0, at);
    }
  }
  return { name, host };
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
    dependency: "",
    scriptOutput: "",
  };
}

/**
 * closingBlock is the text of the lines of npm's closing error block: the last
 * run of lines of the form "npm error ..." in what npm wrote to stderr, from
 * its last code line on. npm writes the block itself after every script ended,
 * and a script that wrote such lines wrote them before it. The lines are
 * without their prefix.
 *
 * A failed script of a dependency is the exception: `npm rebuild` writes the
 * script's output into the block, after npm's own lines for the failure (the
 * code, the folder, "command failed" and the command), so a code line the
 * script printed would be the last one. When packageDir is given and the run
 * holds npm's lines for a command that failed in a folder below
 * packageDir/node_modules, the block starts at the code line of the first such
 * group.
 */
export function closingBlock(stderr: string, packageDir = ""): string[] {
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
  const dependencyStart = dependencyGroupStart(last, packageDir);
  if (dependencyStart >= 0) {
    return last.slice(dependencyStart);
  }
  let start = 0;
  last.forEach((l, i) => {
    if (npmCodeText.test(l)) {
      start = i;
    }
  });
  return last.slice(start);
}

/**
 * dependencyGroupStart is the index of the first code line of the run that
 * npm's lines for a failed command of a dependency follow: a path below
 * packageDir/node_modules and "command failed" within the next four lines. It
 * is -1 when there is none.
 */
function dependencyGroupStart(run: readonly string[], dir: string): number {
  if (dir === "") {
    return -1;
  }
  for (let i = 0; i < run.length; i++) {
    if (!npmCodeText.test(run[i] ?? "")) {
      continue;
    }
    const group = run.slice(i + 1, i + 5);
    if (
      group.some((l) => trimSpace(l) === "command failed") &&
      group.some((l) => dependencyOfPath(l, dir) !== "")
    ) {
      return i;
    }
  }
  return -1;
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
 * firstPath is the folder of the first "path" line of the closing block, or
 * "". The first one is npm's own: what a script printed comes after it.
 */
function firstPath(block: readonly string[]): string {
  for (const l of block) {
    if (l.startsWith("path ")) {
      return trimSpace(l.slice(5));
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
    firstPath(block) === dir
  );
}

/**
 * dependencyOfPath is the name of the dependency whose folder a "path" line
 * of npm's names below dir/node_modules, or "": the name after the last
 * node_modules folder, with its scope.
 */
function dependencyOfPath(line: string, dir: string): string {
  if (!line.startsWith("path ")) {
    return "";
  }
  const prefix = dir + "/node_modules/";
  const path = trimSpace(line.slice(5));
  if (!path.startsWith(prefix)) {
    return "";
  }
  const segments = path.slice(prefix.length).split("/node_modules/");
  return segments[segments.length - 1] ?? "";
}

/**
 * dependencyOf is the name of the dependency whose script npm says failed:
 * the block holds "command failed" and its first path line is a folder below
 * dir/node_modules. It is "" when the block says something else.
 */
function dependencyOf(block: readonly string[], dir: string): string {
  if (dir === "" || !block.some((l) => trimSpace(l) === "command failed")) {
    return "";
  }
  const first = block.find((l) => l.startsWith("path "));
  return first === undefined ? "" : dependencyOfPath(first, dir);
}

/**
 * scriptOutputInBlock is the lines npm's closing block holds after its
 * "command" line: what the failed script wrote. It is project text.
 */
function scriptOutputInBlock(block: readonly string[]): string[] {
  const i = block.findIndex(
    (l) => l.startsWith("command ") && l !== "command failed",
  );
  return i < 0 ? [] : block.slice(i + 1);
}

/**
 * missingBuildTools are the messages of a native build that cannot start, from
 * a closed list, in the order node-gyp needs the tools: Python for the
 * configure step, make for the build, then a compiler. tool is what the
 * reason says the Run's image has none of.
 */
const missingBuildTools: readonly { tool: string; messages: RegExp[] }[] = [
  {
    tool: "Python",
    messages: [
      /Could not find any Python installation to use/,
      /Can't find Python executable/,
    ],
  },
  {
    tool: "make",
    messages: [
      /\bnot found: make$/,
      /\bmake: (?:command )?not found/i,
      /\bspawn make ENOENT/,
    ],
  },
  {
    tool: "C or C++ compiler",
    messages: [
      /\b(?:g\+\+|gcc|cc|c\+\+|clang\+\+|clang): (?:command )?not found/i,
      /\bmake: (?:g\+\+|gcc|cc|c\+\+|clang\+\+|clang): No such file or directory/,
      /\bnot found: (?:g\+\+|gcc|cc|c\+\+)$/,
      /gyp: No Xcode or CLT version detected/,
    ],
  },
];

/** connectionCodes are the error codes of a failed connection or download. */
const connectionCodes = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "ERR_SOCKET_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const wordInText = /[A-Za-z0-9_]+/g;

/** connectionCodeIn is the first connection error code a line holds, or "". */
function connectionCodeIn(lines: readonly string[]): string {
  for (const l of lines) {
    for (const w of l.match(wordInText) ?? []) {
      if (connectionCodes.has(w)) {
        return w;
      }
    }
  }
  return "";
}

/**
 * dependencyVerdict fills v for a failed script of the dependency name, which
 * printed output. A missing build tool is a limit of the Run's image
 * (unsupported), a failed connection is the Run's network (infrastructure
 * error), and any other failure of the script is the project's: its
 * dependency is broken, or is not meant for the image.
 */
function dependencyVerdict(
  v: InstallVerdict,
  name: string,
  output: readonly string[],
  projectFault: (rule: string, title: string) => void,
): void {
  v.dependency = name;
  const shown = shownPackage(name);
  for (const { tool, messages } of missingBuildTools) {
    if (output.some((l) => messages.some((m) => m.test(trimSpace(l))))) {
      v.status = StatusUnsupported;
      v.reasonCode = "native_build_tools_missing";
      v.reason = `the dependency ${shown} builds native code during the install, and the Run's image has no ${tool}`;
      return;
    }
  }
  const connection = connectionCodeIn(output);
  if (connection !== "") {
    v.status = StatusInfrastructureError;
    v.reasonCode = "dependency_download_failed";
    v.reason = `the dependency ${shown} could not download what its install script needs (${connection}). Its lines are in the npm log of the install.`;
    return;
  }
  projectFault(
    "lifecycle-script-failed",
    "A lifecycle script failed during the install",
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
