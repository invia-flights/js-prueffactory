// syntax.parse runs `node --check` on every .js, .cjs and .mjs file of a
// package on the package's Node version (Go: syntax_parse.go). Parse errors
// in Source code and Test code are Gates, parse errors in Test data are
// notes, and Build output is skipped and listed.
import { readFileSync } from "node:fs";

import type {
  Classifier,
  File,
  FileClass,
  Package,
  Project,
} from "../discovery/discovery.ts";
import {
  classifierOf,
  type Context,
  TestData,
} from "../discovery/discovery.ts";
import type { Unsupported } from "../discovery/testcommand.ts";
import { examinesFileClass } from "./file_class_table.ts";
import {
  ContainerInterrupted,
  type ContainerResult,
} from "../docker/driver.ts";
import { quoteJSONString } from "../gocompat/json.ts";
import { ext } from "../gocompat/path.ts";
import {
  compareBytes,
  sortStrings,
  toLower,
  utf8Length,
} from "../gocompat/strings.ts";
import { ContainerCPUs } from "../toolset/toolset.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  Applicable,
  ConfidenceConfirmed,
  type Finding,
  KindDefect,
  type Limitation,
  MaxEvidenceBytes,
  NotApplicable,
  SeverityError,
  SeverityNote,
  StatusCompleted,
  StatusPartial,
  StatusUnsupported,
} from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import { nodeUnsupported } from "./unsupported.ts";
import type { Redactor } from "../redact/redact.ts";
import { redactedAroundColumn } from "./cut_redacted.ts";
import { failedToRun, helperFailed } from "./helper_result.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { shownPath } from "./shown_text.ts";
import {
  requireShape,
  shape,
  UnreadableOutput,
  unreadableResult,
  tooLargeResult,
} from "./tool_output.ts";

export const syntaxParseID = "syntax.parse";

const syntaxParseScript = readFileSync(
  new URL("js/syntax-parse.js", import.meta.url),
);

/**
 * syntaxParseUnsupported is why the Check cannot parse a package: a Node
 * version the tool does not run, or a build step the JavaScript needs before
 * it can run (the source is not what runs). Both are known from Discovery.
 */
export function syntaxParseUnsupported(
  p: Project,
  c: Context,
): Unsupported | null {
  const u = nodeUnsupported(p, c);
  if (u !== null) {
    return u;
  }
  const reason = c.package?.buildStepReason ?? "";
  if (reason !== "") {
    return {
      code: "build_step_required",
      reason:
        "the package needs a build step before its JavaScript can run: " +
        reason,
    };
  }
  return null;
}

export const syntaxParse: Check = {
  applicability(_p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "syntax.parse examines packages, and this is the project Context",
      ];
    }
    const [checked] = parseTargets(c.package);
    if (checked.length === 0) {
      return [
        NotApplicable,
        "the package has no JavaScript files outside Build output",
      ];
    }
    return [Applicable, ""];
  },

  unsupported: syntaxParseUnsupported,

  images(c) {
    if (c.package === null || c.node === null || c.package.buildStepReason) {
      return [];
    }
    const [checked] = parseTargets(c.package);
    return checked.length === 0 ? [] : [c.node.image];
  },

  run: runSyntaxParse,
};

register(syntaxParseID, syntaxParse);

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
 * parseTargets returns the package's JavaScript files that are checked, and
 * the Build output files that are skipped.
 */
export function parseTargets(pkg: Package): [checked: File[], skipped: File[]] {
  const checked: File[] = [];
  const skipped: File[] = [];
  for (const f of pkg.files) {
    if (!isJavaScript(f.packageRel)) {
      continue;
    }
    (examinesFileClass(syntaxParseID, f.class) ? checked : skipped).push(f);
  }
  return [checked, skipped];
}

interface SyntaxFailure {
  path: string;
  line: number;
  column: number;
  rule: string;
  message: string;
  output: string;
}

/** SyntaxLines is what the lines of the helper's stdout say. */
interface SyntaxLines {
  /** nodeVersion is the version of the first line, or null when there is no first line. */
  nodeVersion: string | null;
  /** seen is the number of files that have a result line. */
  seen: number;
  failures: SyntaxFailure[];
  errors: { path: string; message: string }[];
  /** done is true when the last line of the helper was read. */
  done: boolean;
  /** cutLine is true when the output ends in a line without its newline. */
  cutLine: boolean;
}

/**
 * lineShape is a line of the helper's output, which js/syntax-parse.js
 * documents. Which of the optional keys a line must have depends on its
 * state, see readLines.
 */
const lineShape = shape.object(
  {},
  {
    node_version: shape.string,
    done: shape.boolean,
    path: shape.string,
    state: shape.oneOf("ok", "failed", "error"),
    line: shape.number,
    column: shape.number,
    rule: shape.string,
    message: shape.string,
    output: shape.string,
  },
);

const notTheDocument = "it is not the document the helper writes";

/**
 * readLines reads the lines of the helper's stdout. A last line without its
 * newline may be cut off by the end of the container's run and is not read;
 * cutLine says that there was one. A line that is not the documented one
 * throws UnreadableOutput.
 */
function readLines(stdout: Uint8Array): SyntaxLines {
  const out: SyntaxLines = {
    nodeVersion: null,
    seen: 0,
    failures: [],
    errors: [],
    done: false,
    cutLine: false,
  };
  const buf = Buffer.from(stdout);
  let start = 0;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    if (nl < 0) {
      out.cutLine = true;
      break;
    }
    const raw = buf.subarray(start, nl);
    start = nl + 1;
    requireShape("the syntax helper", raw, lineShape);
    const doc = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    if (out.done || (out.nodeVersion === null) !== "node_version" in doc) {
      throw new UnreadableOutput(
        "the syntax helper printed its lines in another order",
        notTheDocument,
      );
    }
    if (typeof doc.node_version === "string") {
      out.nodeVersion = doc.node_version;
    } else if (doc.done === true) {
      out.done = true;
    } else if (typeof doc.path === "string") {
      out.seen++;
      readFileLine(out, doc, doc.path);
    } else {
      throw new UnreadableOutput(
        "a line of the syntax helper is no known line",
        notTheDocument,
      );
    }
  }
  return out;
}

/** readFileLine reads the result line of one file into out. */
function readFileLine(
  out: SyntaxLines,
  doc: Record<string, unknown>,
  path: string,
): void {
  switch (doc.state) {
    case "ok":
      return;
    case "error":
      if (typeof doc.message === "string") {
        out.errors.push({ path, message: doc.message });
        return;
      }
      break;
    case "failed":
      if (
        typeof doc.line === "number" &&
        typeof doc.column === "number" &&
        typeof doc.rule === "string" &&
        typeof doc.message === "string" &&
        typeof doc.output === "string"
      ) {
        out.failures.push({
          path,
          line: doc.line,
          column: doc.column,
          rule: doc.rule,
          message: doc.message,
          output: doc.output,
        });
        return;
      }
      break;
  }
  throw new UnreadableOutput(
    "a result line of the syntax helper lacks what its state needs",
    notTheDocument,
  );
}

/** syntaxInput is the helper's input document, as Go's json.Marshal writes it. */
function syntaxInput(root: string, prefix: string, files: string[]): Buffer {
  const q = (s: string) => quoteJSONString(s, true);
  return Buffer.from(
    `{"root":${q(root)},"display_prefix":${q(prefix)},"cpus":${String(ContainerCPUs)},"files":[${files.map((f) => `{"path":${q(f)}}`).join(",")}]}`,
  );
}

async function runSyntaxParse(
  signal: AbortSignal,
  input: Input,
): Promise<Result> {
  const pkg = input.context.package;
  if (pkg === null) {
    throw new Error("syntax.parse runs in a package Context");
  }
  const res: Result = {
    status: StatusCompleted,
    limitations: skippedBuildOutput(pkg, input.project),
  };

  const u = syntaxParseUnsupported(input.project, input.context);
  if (u !== null) {
    res.status = StatusUnsupported;
    res.reasonCode = u.code;
    res.reason = u.reason;
    return res;
  }

  const [checked] = parseTargets(pkg);
  let root = "/snapshot";
  let prefix = "";
  if (pkg.path !== ".") {
    root += "/" + pkg.path;
    prefix = pkg.path + "/";
  }
  const classOf = new Map<string, FileClass>();
  for (const f of checked) {
    classOf.set(f.path, f.class);
  }
  const inputJSON = syntaxInput(
    root,
    prefix,
    checked.map((f) => f.packageRel),
  );

  res.command = ["node", "/jspf/syntax-parse.js", "/jspf/input.json"];
  const docker = input.docker;
  const node = input.context.node;
  if (docker === null || node === null) {
    // Go dereferenced the nil driver or Node runtime here and panicked.
    throw new Error("no Docker driver or Node image is configured");
  }
  let container: ContainerResult;
  let interrupted = false;
  try {
    container = await docker.runContainer(signal, {
      name: "syntax-" + toLower(input.context.id),
      image: node.image,
      cmd: res.command,
      workDir: root,
      network: input.network,
      mounts: [
        { volume: input.snapshotVolume, path: "/snapshot", readOnly: true },
      ],
      files: [
        {
          path: "/jspf/syntax-parse.js",
          mode: 0o644,
          content: syntaxParseScript,
        },
        { path: "/jspf/input.json", mode: 0o644, content: inputJSON },
      ],
    });
  } catch (err) {
    // The time limit, the Budget or a cancellation ended the container: the
    // lines it had written stay. Without its first line the helper did not
    // get as far as checking a file.
    if (!(err instanceof ContainerInterrupted)) {
      return failedToRun(res, err);
    }
    if (Buffer.from(err.stdout).indexOf(0x0a) < 0) {
      return failedToRun(res, err);
    }
    interrupted = true;
    container = {
      exitCode: -1,
      oomKilled: false,
      stdout: err.stdout,
      stderr: err.stderr,
      stoppedAfterGrace: false,
    };
  }
  const exit = container.exitCode;
  res.tool = { name: "node --check", version: null, exit_code: exit };

  if (exit !== 0 && !interrupted) {
    return helperFailed(res, "syntax", container, 400, input.redactor);
  }
  const tooLarge = tooLargeResult(
    res,
    syntaxParseID,
    input.context.id,
    "node --check",
    "syntax",
    container,
  );
  if (tooLarge !== undefined) {
    return tooLarge;
  }
  // A helper that exits cleanly but prints something else than its lines
  // says nothing about the files, and its failures are Gates: a tool
  // problem, with the raw output kept, never a failure of a file.
  let out: SyntaxLines;
  try {
    out = readLines(container.stdout);
    if (
      out.nodeVersion === null ||
      (!interrupted && (!out.done || out.cutLine))
    ) {
      throw new UnreadableOutput(
        "the syntax helper did not print all its lines",
        notTheDocument,
      );
    }
  } catch (err) {
    return unreadableResult(
      res,
      syntaxParseID,
      input.context.id,
      "node --check",
      "syntax",
      container,
      err instanceof UnreadableOutput ? err.summary : notTheDocument,
    );
  }
  res.tool.version = out.nodeVersion;

  const failures = out.failures;
  failures.sort((a, b) => compareBytes(a.path, b.path));
  const findings: Finding[] = [];
  for (const f of failures) {
    const inTestData = classOf.get(f.path) === TestData;
    const finding = newFinding({
      check_id: syntaxParseID,
      context_id: input.context.id,
      rule_id: f.rule,
      fingerprint: newFingerprint(syntaxParseID, f.rule, f.path, f.message),
      kind: KindDefect,
      severity: SeverityError,
      confidence: ConfidenceConfirmed,
      gate: true,
      in_test_data: inTestData,
      title: "JavaScript file does not parse",
      message: "node --check reports a syntax error in this file.",
      locations: [input.location("primary", f.path, f.line, f.column)],
      evidence: [
        untrusted(
          "tool_output",
          evidenceText(input.redactor, f),
          "node --check",
        ),
      ],
      reproduction: input.reproduction(syntaxParseID),
      limitations: [],
    });
    if (inTestData) {
      finding.severity = SeverityNote;
      finding.gate = false;
      finding.message =
        "node --check reports a syntax error in a Test data file. Test data may be invalid on purpose, so this is only a note.";
    }
    findings.push(finding);
  }
  if (findings.length > 0) {
    res.findings = findings;
  }

  const first = out.errors[0];
  const notChecked = checked.length - out.seen;
  if (interrupted && notChecked > 0) {
    // The Check watched its own limits: what it read stands, whatever ended
    // the container. The engine still turns a cancelled Run into cancelled.
    const text = `${String(notChecked)} of ${String(checked.length)} files were not checked before the time limit`;
    res.status = StatusPartial;
    res.reasonCode = "files_not_checked";
    res.reason = text;
    res.keepsStatus = true;
    (res.limitations ??= []).push({
      reason_code: "files_not_checked",
      message: text,
      check_id: syntaxParseID,
      path: input.manifestPath(),
    });
    if (first !== undefined) {
      res.reason += `; ${couldNotRun(out, checked.length)}`;
    }
    return res;
  }
  if (first !== undefined) {
    res.status = StatusPartial;
    res.reasonCode = "check_could_not_run_on_some_files";
    res.reason = couldNotRun(out, checked.length);
    return res;
  }
  res.status = StatusCompleted;
  return res;
}

/** couldNotRun says for how many files node --check did not run, with the first of them. */
function couldNotRun(out: SyntaxLines, total: number): string {
  const first = out.errors[0];
  return `node --check could not be run on ${String(out.errors.length)} of ${String(total)} files, for example ${shownPath(first?.path ?? "")}: ${first?.message ?? ""}`;
}

/**
 * evidenceText is the output of node --check for the Evidence. The helper
 * keeps a line of the output to the neighbourhood of the error column; a
 * longer text comes only from a helper that does not, and its long lines are
 * cut around the column here, so that the snippet shows the error and not the
 * start of a minified line.
 */
function evidenceText(redactor: Redactor, f: SyntaxFailure): string {
  if (utf8Length(f.output) <= MaxEvidenceBytes) {
    return f.output;
  }
  return redactedAroundColumn(redactor, f.output, f.column, 800);
}

/**
 * skippedBuildOutput lists the Build output the Check did not look at, one
 * Limitation per build folder or minified file.
 */
function skippedBuildOutput(pkg: Package, project: Project): Limitation[] {
  const [, skipped] = parseTargets(pkg);
  const classifier = classifierOf(project);
  const counts = new Map<string, number>();
  for (const f of skipped) {
    const r = buildOutputRoot(f.path, classifier);
    counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  return sortStrings([...counts.keys()]).map((r) => ({
    reason_code: "build_output_skipped",
    message: `${String(counts.get(r))} JavaScript file(s) not examined because they are Build output`,
    check_id: syntaxParseID,
    path: r,
  }));
}

/**
 * buildOutputRoot returns the shortest path that makes a file Build output:
 * the build folder itself (dist, build or coverage directly in a package's
 * folder, see the Classifier), or the file for a minified file.
 */
export function buildOutputRoot(file: string, classifier: Classifier): string {
  const slash = file.lastIndexOf("/");
  const root = classifier.buildFolderOf(slash < 0 ? "" : file.slice(0, slash));
  return root === "" ? file : root;
}
