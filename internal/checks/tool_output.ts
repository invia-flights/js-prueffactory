// The rule for a tool whose output cannot be read (spec "Trustworthy gates").
//
// A Tool adapter turns what a tool printed into Findings. When the output does
// not have the shape the tool documents, the adapter cannot say anything about
// the project: the Check execution ends tool_error (or partial, when other
// files or packages could be read) with the reason code
// tool_output_unreadable. The reading failure never becomes a Finding, and so
// never a Gate. A tool's output blames the project only when the tool says so
// in its own documented way, such as Biome's configuration diagnostics.
//
// How an adapter uses this file:
//
//   const outputs = new ToolOutputs(checkID, input.context.id);
//   ...
//   // once per tool call; `parse` is the adapter's reader and throws
//   // UnreadableOutput for output it cannot read. An unreadable call is
//   // recorded, not rethrown. Any other error is a defect of the adapter and
//   // is rethrown: the execution ends internal_error.
//   const found = outputs.read("hadolint", "hadolint-1", c, () => hadolintFindings(input, c.stdout));
//   if (found !== undefined) appendAll(findings, found);
//   ...
//   res.status = StatusCompleted;
//   outputs.apply(res); // tool_error, or partial when some call was read
//
// A call that gave an answer the adapter understood without `read` (a
// documented error message that blames the project) is recorded with
// outputs.answered(), so that unreadable output of another call makes the
// Check partial and not a tool error. A call whose streams the execution
// already keeps in a log is recorded with rejectLogged, which stores only the
// files besides it; a tool whose raw output may hold what redaction removes
// (gitleaks) is recorded with rejectWithheld and keeps none.
//
// Output that the Docker wrapper cut (a stream beyond maxCapture bytes, 32
// MiB) is its own case: the reader would see a stream that stops in the
// middle, or one that ends in a place that looks whole. `read` takes the
// stream it parses and records a call whose stream was cut as too large
// without calling the reader; an adapter that does not use `read` asks
// tooLargeResult before it parses. The Check then ends tool_error with the
// reason code tool_output_too_large and the reason "the tool printed more
// than 32 MiB"; the start of the output is kept like unreadable output. Only
// the stream the adapter parses counts: a cut stderr does not matter to a
// reader of stdout.
//
// A reader that also wants to reject JSON with another shape than the
// documented one calls requireShape after it decoded the output. The raw
// stdout and stderr of an unreadable call become two artifacts of the
// execution, each capped at maxRawOutputBytes. The cut is made by finalize
// after redaction (Artifact.maxBytes), so a secret in the output is replaced
// before anything is cut off.
import { maxCapture } from "../docker/common.ts";
import { quote } from "../resultset/quote.ts";
import {
  type Artifact,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
} from "../resultset/types.ts";
import { newArtifact } from "../resultset/zero.ts";
import type { Result } from "./input.ts";

/** maxRawOutputBytes is the cap of each raw output artifact, in bytes. */
export const maxRawOutputBytes = 1 << 20;

/**
 * maxKeptCalls is how many unreadable calls of one execution keep their raw
 * output as artifacts. A Check that runs a tool once per file would
 * otherwise write two files for every one of them.
 */
export const maxKeptCalls = 3;

/**
 * UnreadableOutput is what a reader throws for output that does not have the
 * documented shape. message is for tests and logs; summary is the short,
 * fixed-vocabulary sentence the Report may show, and never holds text of the
 * tool or the project.
 */
export class UnreadableOutput extends Error {
  readonly summary: string;
  constructor(message: string, summary: string, options?: ErrorOptions) {
    super(message, options);
    this.summary = summary;
  }
}

// --- shapes of JSON output ---

/** Shape describes the JSON a tool documents, as far as an adapter relies on it. */
export type Shape =
  | { readonly kind: "string" | "number" | "boolean" }
  | { readonly kind: "array"; readonly of: Shape }
  | { readonly kind: "nullable"; readonly of: Shape }
  | { readonly kind: "map"; readonly of: Shape }
  | { readonly kind: "oneOf"; readonly values: readonly string[] }
  | {
      readonly kind: "object";
      readonly required: Readonly<Record<string, Shape>>;
      readonly optional: Readonly<Record<string, Shape>>;
    };

export const shape = {
  string: { kind: "string" } as Shape,
  number: { kind: "number" } as Shape,
  boolean: { kind: "boolean" } as Shape,
  array: (of: Shape): Shape => ({ kind: "array", of }),
  nullable: (of: Shape): Shape => ({ kind: "nullable", of }),
  /** mapOf is an object whose every value has the shape, whatever its keys. */
  mapOf: (of: Shape): Shape => ({ kind: "map", of }),
  /** oneOf is a string that is one of the documented words. */
  oneOf: (...values: string[]): Shape => ({ kind: "oneOf", values }),
  /**
   * object is a JSON object that has every required key with its shape. A
   * key in optional may be missing, but when it is there it has its shape.
   * Other keys are ignored: a tool may add keys without breaking its reader.
   */
  object: (
    required: Readonly<Record<string, Shape>>,
    optional: Readonly<Record<string, Shape>> = {},
  ): Shape => ({ kind: "object", required, optional }),
};

/**
 * requireShape decodes output as JSON and checks it against the shape the
 * tool documents. It throws UnreadableOutput when the output is not JSON or
 * has another shape, such as a renamed key, a missing array or a value of
 * another type. A reader calls it so that output of a changed shape never
 * reads as "nothing found".
 */
export function requireShape(
  tool: string,
  output: Uint8Array,
  expected: Shape,
): void {
  let doc: unknown;
  try {
    doc = JSON.parse(Buffer.from(output).toString("utf8"));
  } catch (err) {
    throw new UnreadableOutput(
      `${tool} printed no JSON`,
      "it is not valid JSON",
      { cause: err },
    );
  }
  const problem = shapeProblem(doc, expected, "$");
  if (problem !== "") {
    throw new UnreadableOutput(
      `${tool} printed JSON of another shape than it documents: ${problem}`,
      `its JSON does not have the shape ${tool} documents`,
    );
  }
}

/** shapeProblem says where value breaks the shape, or "" when it fits. */
function shapeProblem(value: unknown, expected: Shape, at: string): string {
  switch (expected.kind) {
    case "string":
    case "number":
    case "boolean":
      return typeof value === expected.kind
        ? ""
        : `${at} is not a ${expected.kind}`;
    case "oneOf":
      return typeof value === "string" && expected.values.includes(value)
        ? ""
        : `${at} is not one of the documented words`;
    case "nullable":
      return value === null ? "" : shapeProblem(value, expected.of, at);
    case "map": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return `${at} is not an object`;
      }
      for (const [key, v] of Object.entries(value)) {
        const p = shapeProblem(v, expected.of, `${at}.${key}`);
        if (p !== "") {
          return p;
        }
      }
      return "";
    }
    case "array": {
      if (!Array.isArray(value)) {
        return `${at} is not an array`;
      }
      for (const [i, e] of (value as unknown[]).entries()) {
        const p = shapeProblem(e, expected.of, `${at}[${String(i)}]`);
        if (p !== "") {
          return p;
        }
      }
      return "";
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return `${at} is not an object`;
      }
      const obj = value as Record<string, unknown>;
      for (const [key, s] of Object.entries(expected.required)) {
        const found = member(obj, key);
        if (found === undefined) {
          return `${at}.${key} is missing`;
        }
        const p = shapeProblem(found.value, s, `${at}.${key}`);
        if (p !== "") {
          return p;
        }
      }
      for (const [key, s] of Object.entries(expected.optional)) {
        const found = member(obj, key);
        if (found !== undefined) {
          const p = shapeProblem(found.value, s, `${at}.${key}`);
          if (p !== "") {
            return p;
          }
        }
      }
      return "";
    }
  }
}

/**
 * member finds a key of a JSON object the way the adapters' decoder does
 * (Go's encoding/json): the exact key, or else one that differs only in case.
 */
function member(
  obj: Record<string, unknown>,
  key: string,
): { value: unknown } | undefined {
  if (Object.hasOwn(obj, key)) {
    return { value: obj[key] };
  }
  const lower = key.toLowerCase();
  const other = Object.keys(obj).find((k) => k.toLowerCase() === lower);
  return other === undefined ? undefined : { value: obj[other] };
}

// --- the raw output of one call ---

/**
 * RawCall is what a tool call left behind: the two streams, and whether the
 * Docker wrapper cut one of them at its limit (ContainerResult has these
 * fields, so a container result is a RawCall).
 */
export interface RawCall {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly stdoutTruncated?: boolean;
  readonly stderrTruncated?: boolean;
}

/**
 * Streams says which stream of a call an adapter parses: "both" for an
 * adapter that reads the two together.
 */
export type Streams = "stdout" | "stderr" | "both";

/** tooLargeSummary is why a call is too large; the limit is maxCapture. */
export const tooLargeSummary = `the tool printed more than ${String(maxCapture >> 20)} MiB`;

/** tooLargeReasonCode is the reason code of a Check whose tool printed too much. */
export const tooLargeReasonCode = "tool_output_too_large";

/**
 * outputCut says whether the Docker wrapper dropped output of the stream
 * that the adapter parses.
 */
export function outputCut(c: RawCall, streams: Streams = "stdout"): boolean {
  const out = c.stdoutTruncated === true;
  const err = c.stderrTruncated === true;
  switch (streams) {
    case "stdout":
      return out;
    case "stderr":
      return err;
    case "both":
      return out || err;
  }
}

/**
 * rawOutputArtifacts are the two artifacts of one call's raw output. name
 * is the call's own name, such as the container name `hadolint-2`, and must
 * be unique within the Check. Each artifact may be cut to maxRawOutputBytes
 * by finalize, which records the cut.
 */
export function rawOutputArtifacts(
  checkID: string,
  contextID: string,
  name: string,
  c: RawCall,
): Artifact[] {
  const make = (stream: "stdout" | "stderr", bytes: Uint8Array): Artifact =>
    newArtifact({
      id: `raw-${name}-${stream}`,
      path: `artifacts/${checkID}/${contextID}/${name}.${stream}.txt`,
      media_type: "text/plain; charset=utf-8",
      content: bytes,
      maxBytes: maxRawOutputBytes,
    });
  return [make("stdout", c.stdout), make("stderr", c.stderr)];
}

/** RawFile is a file a tool wrote, such as the coverage report of c8. */
export interface RawFile {
  /** name is the file's name, unique among the files of one call. */
  readonly name: string;
  readonly content: Uint8Array;
}

/**
 * rawFileArtifacts are the artifacts of files a tool wrote and the adapter
 * could not read, for a tool whose answer is a file and not its stdout.
 * call is the call's own name; each artifact is `<call>.<name>` below the
 * Check's folder, cut to maxRawOutputBytes by finalize like the streams.
 */
export function rawFileArtifacts(
  checkID: string,
  contextID: string,
  call: string,
  files: readonly RawFile[],
): Artifact[] {
  return files.map((f) =>
    newArtifact({
      id: `raw-${call}-${f.name}`,
      path: `artifacts/${checkID}/${contextID}/${call}.${f.name}`,
      media_type: "text/plain; charset=utf-8",
      content: f.content,
      maxBytes: maxRawOutputBytes,
    }),
  );
}

interface Unreadable {
  tool: string;
  summary: string;
  where: string;
  artifacts: Artifact[];
  /**
   * logged are paths of artifacts of the execution that already hold the
   * call's streams: the reason names them, and the streams are not stored a
   * second time.
   */
  logged: string[];
  /**
   * withheld is why the call's raw output is not kept at all, or "" when it
   * is kept. A tool whose output may hold the secrets it looks for says so.
   */
  withheld: string;
  /** files is true for a call whose raw output is files the tool wrote. */
  files: boolean;
  /** tooLarge is true for a call whose output the Docker wrapper cut. */
  tooLarge: boolean;
}

/**
 * ToolOutputs collects, for one Check execution, which tool calls had output
 * that could not be read, and turns them into the execution's status, reason
 * and artifacts.
 */
export class ToolOutputs {
  readonly #check: string;
  readonly #context: string;
  #read = 0;
  readonly #unreadable: Unreadable[] = [];

  constructor(checkID: string, contextID: string) {
    this.#check = checkID;
    this.#context = contextID;
  }

  /**
   * read runs parse, the adapter's reader of one call's output, and returns
   * what it returned. When it throws UnreadableOutput, the call is recorded
   * as unreadable, its raw output is kept, and read returns undefined. Any
   * other error is a defect of the adapter and passes through: the Check
   * execution ends tool_error with the reason code internal_error. tool is the tool's
   * name as the Report shows it, call a name that is unique within the Check,
   * and where an optional trusted text that says which file or group of files
   * the call was about. streams is the stream parse reads: when the Docker
   * wrapper cut it, parse is not called and the call is recorded as too
   * large.
   */
  read<T>(
    tool: string,
    call: string,
    c: RawCall,
    parse: () => T,
    where = "",
    streams: Streams = "stdout",
  ): T | undefined {
    if (outputCut(c, streams)) {
      this.rejectTooLarge(tool, call, c, where);
      return undefined;
    }
    try {
      const out = parse();
      this.#read++;
      return out;
    } catch (err) {
      if (!(err instanceof UnreadableOutput)) {
        // A defect of the adapter (a type error, a bug), not a failure the
        // tool's output documents. The execution ends internal_error and the
        // log names the error (see the catch in the engine's execute).
        throw err;
      }
      this.reject(tool, call, c, err.summary, where);
      return undefined;
    }
  }

  /**
   * reject records a call as unreadable for a reason the adapter found
   * itself, such as an exit code that contradicts an empty answer. extra are
   * files the call wrote besides its streams, kept with them.
   */
  reject(
    tool: string,
    call: string,
    c: RawCall,
    summary: string,
    where = "",
    extra: readonly RawFile[] = [],
  ): void {
    this.#unreadable.push({
      tool,
      summary,
      where,
      logged: [],
      withheld: "",
      tooLarge: false,
      files: extra.length > 0,
      artifacts:
        this.#unreadable.length < maxKeptCalls
          ? [
              ...rawOutputArtifacts(this.#check, this.#context, call, c),
              ...rawFileArtifacts(this.#check, this.#context, call, extra),
            ]
          : [],
    });
  }

  /**
   * rejectTooLarge records a call whose output the Docker wrapper cut. The
   * start of the output is kept like that of an unreadable call, or not at
   * all when withheld says why (as rejectWithheld).
   */
  rejectTooLarge(
    tool: string,
    call: string,
    c: RawCall,
    where = "",
    withheld = "",
  ): void {
    this.#unreadable.push({
      tool,
      summary: tooLargeSummary,
      where,
      logged: [],
      withheld,
      tooLarge: true,
      files: false,
      artifacts:
        withheld === "" && this.#unreadable.length < maxKeptCalls
          ? rawOutputArtifacts(this.#check, this.#context, call, c)
          : [],
    });
  }

  /**
   * rejectFiles is reject for a tool whose answer is files it wrote, not
   * its stdout: the files are kept as the call's raw output.
   */
  rejectFiles(
    tool: string,
    call: string,
    files: readonly RawFile[],
    summary: string,
    where = "",
  ): void {
    this.#unreadable.push({
      tool,
      summary,
      where,
      logged: [],
      withheld: "",
      tooLarge: false,
      files: true,
      artifacts:
        this.#unreadable.length < maxKeptCalls
          ? rawFileArtifacts(this.#check, this.#context, call, files)
          : [],
    });
  }

  /**
   * rejectWithheld is reject for a tool whose raw output must not be kept,
   * because it may hold what redaction exists to remove and nothing known to
   * redaction covers it: why completes "The raw output of the tool is not
   * kept, because ...".
   */
  rejectWithheld(tool: string, summary: string, why: string, where = ""): void {
    this.#unreadable.push({
      tool,
      summary,
      where,
      logged: [],
      withheld: why,
      tooLarge: false,
      files: false,
      artifacts: [],
    });
  }

  /**
   * answered records a call that gave an answer the adapter understood
   * without read, such as a documented error message that blames the
   * project. It counts like a call that was read: the Check is partial, not
   * a tool error, when another call of it is unreadable.
   */
  answered(): void {
    this.#read++;
  }

  /**
   * rejectLogged is reject for a call whose stdout and stderr the execution
   * already keeps in an artifact of its own, such as a command log at
   * logPath: the streams are not stored a second time, the reason names that
   * artifact, and extra are the files the call wrote besides its streams.
   * The caller adds the artifact at logPath to the execution itself.
   */
  rejectLogged(
    tool: string,
    call: string,
    logPath: string,
    summary: string,
    where = "",
    extra: readonly RawFile[] = [],
  ): void {
    this.#unreadable.push({
      tool,
      summary,
      where,
      logged: [logPath],
      withheld: "",
      tooLarge: false,
      files: true,
      artifacts:
        this.#unreadable.length < maxKeptCalls
          ? rawFileArtifacts(this.#check, this.#context, call, extra)
          : [],
    });
  }

  /** unreadableCalls is how many calls were recorded as unreadable. */
  get unreadableCalls(): number {
    return this.#unreadable.length;
  }

  /**
   * apply sets res to what the unreadable calls mean: tool_error when no call
   * could be read, partial when some could, both with the reason code
   * tool_output_unreadable (tool_output_too_large when every unreadable call
   * was cut by the Docker wrapper) and a reason that names the raw output
   * artifacts.
   * It adds the artifacts to res. It changes nothing when every call was
   * read, and it never replaces a status that is worse than partial: it only
   * adds the artifacts then.
   */
  apply(res: Result): void {
    const first = this.#unreadable[0];
    if (first === undefined) {
      return;
    }
    const artifacts = this.#unreadable.flatMap((u) => u.artifacts);
    res.artifacts = [...(res.artifacts ?? []), ...artifacts];
    if (res.status !== StatusCompleted && res.status !== StatusPartial) {
      return;
    }
    const total = this.#read + this.#unreadable.length;
    const tools = [...new Set(this.#unreadable.map((u) => u.tool))];
    let reason = `The output of ${tools.join(" and ")} could not be read: ${first.summary}`;
    if (first.where !== "") {
      reason += ` (${first.where})`;
    }
    reason +=
      total > 1
        ? `; ${String(this.#unreadable.length)} of ${String(total)} tool calls are affected.`
        : ".";
    const kept = this.#unreadable.filter(
      (u) => u.artifacts.length > 0 || u.logged.length > 0,
    );
    if (kept.length > 0) {
      const which =
        kept.length === 1
          ? "that call are"
          : `the first ${String(kept.length)} such calls are`;
      const raw = this.#unreadable.some((u) => u.files)
        ? "raw output"
        : "raw stdout and stderr";
      const paths = kept.flatMap((u) => [
        ...u.logged,
        ...u.artifacts.map((a) => a.path),
      ]);
      reason += ` The ${raw} of ${which} in ${paths.map((p) => quote(p)).join(", ")}.`;
    }
    for (const u of this.#unreadable) {
      if (u.withheld !== "") {
        reason += ` The raw output of ${u.tool} is not kept, because ${u.withheld}.`;
      }
    }
    reason += " No Finding was made from them.";
    if (res.status === StatusPartial && (res.reason ?? "") !== "") {
      // One reason code fits an execution; the one it had stays readable here.
      const code =
        res.reasonCode !== undefined && res.reasonCode !== ""
          ? ` (${res.reasonCode})`
          : "";
      reason += ` Also${code}: ${res.reason ?? ""}`;
    }
    res.status = this.#read > 0 ? StatusPartial : StatusToolError;
    res.reasonCode = this.#unreadable.every((u) => u.tooLarge)
      ? tooLargeReasonCode
      : "tool_output_unreadable";
    res.reason = reason;
  }
}

/**
 * unreadableResult is the Result of a Check whose only tool call printed
 * output that could not be read: res with the status tool_error, the reason
 * code tool_output_unreadable and the call's raw output as artifacts. Whatever
 * res already holds, such as the command and the tool, is kept; its Findings
 * are the adapter's to leave out. call names the call, as ToolOutputs.reject
 * wants it. A non-empty withheld keeps the raw output out of the Report, as
 * ToolOutputs.rejectWithheld does, for a tool whose output may hold secrets.
 */
export function unreadableResult(
  res: Result,
  checkID: string,
  contextID: string,
  tool: string,
  call: string,
  c: RawCall,
  summary: string,
  where = "",
  withheld = "",
): Result {
  const outputs = new ToolOutputs(checkID, contextID);
  if (withheld === "") {
    outputs.reject(tool, call, c, summary, where);
  } else {
    outputs.rejectWithheld(tool, summary, withheld, where);
  }
  const out: Result = { ...res, status: StatusCompleted };
  delete out.reasonCode;
  delete out.reason;
  outputs.apply(out);
  return out;
}

/**
 * markTooLarge is the Result of a Check whose tool printed more than the
 * Docker wrapper keeps: res with the status tool_error, the reason code
 * tool_output_too_large and the start of the output as artifacts. The other
 * parameters are those of unreadableResult. An adapter that does not know
 * whether the stream was cut calls tooLargeResult instead.
 */
export function markTooLarge(
  res: Result,
  checkID: string,
  contextID: string,
  tool: string,
  call: string,
  c: RawCall,
  where = "",
  withheld = "",
): Result {
  const outputs = new ToolOutputs(checkID, contextID);
  outputs.rejectTooLarge(tool, call, c, where, withheld);
  const out: Result = { ...res, status: StatusCompleted };
  delete out.reasonCode;
  delete out.reason;
  outputs.apply(out);
  return out;
}

/**
 * tooLargeResult is markTooLarge for a call whose stream may not have been
 * cut: it returns undefined when the stream the adapter parses is whole, so
 * an adapter writes `const big = tooLargeResult(...); if (big !== undefined)
 * return big;` before it parses.
 */
export function tooLargeResult(
  res: Result,
  checkID: string,
  contextID: string,
  tool: string,
  call: string,
  c: RawCall,
  streams: Streams = "stdout",
  where = "",
  withheld = "",
): Result | undefined {
  return outputCut(c, streams)
    ? markTooLarge(res, checkID, contextID, tool, call, c, where, withheld)
    : undefined;
}
