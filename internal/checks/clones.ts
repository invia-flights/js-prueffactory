// quality.clones runs jscpd in classic token mode over the project's Source
// code and Test code, each scanned on its own so that a block copied from a
// test into Source code is not hidden by test boilerplate. Test data and
// Build output are never scanned. A clone is a note and never a Gate. The
// duplication percentage of Source code is a metric (Go: clones.go).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import type { Project } from "../discovery/discovery.ts";
import { TestCode } from "../discovery/discovery.ts";
import type { ContainerResult } from "../docker/driver.ts";
import { quoteJSONString } from "../gocompat/json.ts";
import { ext } from "../gocompat/path.ts";
import { compareBytes } from "../gocompat/strings.ts";
import { type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  Applicable,
  ConfidenceConfirmed,
  type Finding,
  KindHint,
  type Metric,
  NotApplicable,
  SeverityNote,
  StatusCompleted,
  StatusPartial,
  StatusToolError,
} from "../resultset/types.ts";
import { findingsCut } from "../resultset/reason_codes.ts";
import { newFinding, newLimitation, newMetric } from "../resultset/zero.ts";
import { npmTool } from "../toolset/npmtools.ts";
import { MountPath, ToolBin } from "../toolvolume/toolvolume.ts";
import { type Check, register } from "./check.ts";
import {
  failedToRun,
  helperFailed,
  toolsetUnavailable,
} from "./helper_result.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { redactedOneLineTail } from "./cut_redacted.ts";
import { shownPath } from "./shown_text.ts";
import {
  requireShape,
  shape,
  ToolOutputs,
  UnreadableOutput,
  tooLargeResult,
  unreadableResult,
} from "./tool_output.ts";
import { metricDuplicationPercentPrefix } from "./names.ts";
import { examinesFileClass } from "./file_class_table.ts";
import { defaultNodeImageRef } from "../toolset/node.ts";

export const clonesID = "quality.clones";

const clonesScript = readFileSync(new URL("js/clones.js", import.meta.url));

export const clones: Check = {
  applicability(p) {
    const [source, test] = cloneTargets(p);
    if (source.length + test.length === 0) {
      return [
        NotApplicable,
        "the project has no JavaScript or TypeScript files outside Test data and Build output",
      ];
    }
    return [Applicable, ""];
  },

  /** images tells the engine which image run will use. */
  images() {
    return [defaultNodeImageRef()];
  },

  /** usesToolset says that jscpd comes from the toolset volume. */
  usesToolset() {
    return true;
  },

  run: runClones,
};

register(clonesID, clones);

/** isCloneCandidate says whether jscpd is given a file. */
export function isCloneCandidate(rel: string): boolean {
  switch (ext(rel)) {
    case ".js":
    case ".cjs":
    case ".mjs":
    case ".jsx":
    case ".ts":
    case ".mts":
    case ".cts":
    case ".tsx":
      return true;
  }
  return false;
}

/**
 * cloneTargets returns the project-relative paths of the Source code and Test
 * code files to scan.
 */
export function cloneTargets(p: Project): [source: string[], test: string[]] {
  const source: string[] = [];
  const test: string[] = [];
  for (const f of p.files) {
    if (!isCloneCandidate(f.path)) {
      continue;
    }
    if (!examinesFileClass(clonesID, f.class)) {
      continue;
    }
    // The files of Test code are scanned apart from the others.
    (f.class === TestCode ? test : source).push(f.path);
  }
  return [source, test];
}

/** ClonePlace is one side of a clone. */
export interface ClonePlace {
  path: string;
  start: number;
  end: number;
}

/** CloneBlock is one clone: two places with the same tokens. */
export interface CloneBlock {
  first: ClonePlace;
  second: ClonePlace;
  lines: number;
  tokens: number;
  fragment: string;
}

/** CloneGroup is the helper's result for one scan: Source code or Test code. */
export interface CloneGroup {
  name: string;
  files: number;
  percentage: number;
  duplicated_lines: number;
  lines: number;
  clones: CloneBlock[];
  error: string;
  /**
   * unreadable is "not_json" or "other_shape" for a group whose jscpd run
   * ended cleanly but wrote a report that cannot be read, and raw is the start
   * of that report. Both are "" for any other group.
   */
  unreadable: string;
  raw: string;
}

/** CloneOutput is what the helper prints. */
export interface CloneOutput {
  version: string;
  groups: CloneGroup[];
}

const str: Schema = { kind: "string" };
const int: Schema = { kind: "int" };
const placeType = "checks.clonePlace";
const place: Schema = {
  kind: "struct",
  type: placeType,
  fields: [
    { name: "path", schema: str },
    { name: "start", schema: int },
    { name: "end", schema: int },
  ],
};
const blockType = "checks.cloneBlock";
const groupType = "checks.cloneGroup";
const outputSchema: Schema = {
  kind: "struct",
  type: "checks.cloneOutput",
  fields: [
    { name: "version", schema: str },
    {
      name: "groups",
      schema: {
        kind: "slice",
        type: "[]" + groupType,
        elem: {
          kind: "struct",
          type: groupType,
          fields: [
            { name: "name", schema: str },
            { name: "files", schema: int },
            { name: "percentage", schema: { kind: "float64" } },
            { name: "duplicated_lines", schema: int },
            { name: "lines", schema: int },
            {
              name: "clones",
              schema: {
                kind: "slice",
                type: "[]" + blockType,
                elem: {
                  kind: "struct",
                  type: blockType,
                  fields: [
                    { name: "first", schema: place },
                    { name: "second", schema: place },
                    { name: "lines", schema: int },
                    { name: "tokens", schema: int },
                    { name: "fragment", schema: str },
                  ],
                },
              },
            },
            { name: "error", schema: str },
            { name: "unreadable", schema: str },
            { name: "raw", schema: str },
          ],
        },
      },
    },
  ],
};

const clonePlaceShape = shape.object(
  { path: shape.string },
  { start: shape.number, end: shape.number },
);

/** cloneOutputShape is the document js/clones.js documents. */
const cloneOutputShape = shape.object({
  version: shape.string,
  groups: shape.array(
    shape.object(
      {
        name: shape.string,
        files: shape.number,
        percentage: shape.number,
        duplicated_lines: shape.number,
        lines: shape.number,
        clones: shape.array(
          shape.object(
            { first: clonePlaceShape, second: clonePlaceShape },
            {
              lines: shape.number,
              tokens: shape.number,
              fragment: shape.string,
            },
          ),
        ),
      },
      {
        error: shape.string,
        unreadable: shape.oneOf("not_json", "other_shape"),
        raw: shape.string,
      },
    ),
  ),
});

interface RawList<T> {
  items(): T[];
}
interface RawPlace {
  path: string;
  start: bigint;
  end: bigint;
}

/**
 * parseCloneOutput decodes the helper's output as Go's json.Unmarshal does,
 * and throws where Go returned an error.
 */
export function parseCloneOutput(stdout: Uint8Array): CloneOutput {
  const raw = unmarshal(stdout, outputSchema) as {
    version: string;
    groups: RawList<{
      name: string;
      files: bigint;
      percentage: number;
      duplicated_lines: bigint;
      lines: bigint;
      clones: RawList<{
        first: RawPlace;
        second: RawPlace;
        lines: bigint;
        tokens: bigint;
        fragment: string;
      }> | null;
      error: string;
      unreadable: string;
      raw: string;
    }> | null;
  };
  const place = (p: RawPlace): ClonePlace => ({
    path: p.path,
    start: Number(p.start),
    end: Number(p.end),
  });
  return {
    version: raw.version,
    groups: (raw.groups?.items() ?? []).map((g) => ({
      name: g.name,
      files: Number(g.files),
      percentage: g.percentage,
      duplicated_lines: Number(g.duplicated_lines),
      lines: Number(g.lines),
      clones: (g.clones?.items() ?? []).map((b) => ({
        first: place(b.first),
        second: place(b.second),
        lines: Number(b.lines),
        tokens: Number(b.tokens),
        fragment: b.fragment,
      })),
      error: g.error,
      unreadable: g.unreadable,
      raw: g.raw,
    })),
  };
}

/**
 * cloneHelperInput builds the helper's input document as Go's json.Marshal
 * writes it. An empty group is an empty list, never null.
 */
export function cloneHelperInput(
  source: readonly string[],
  test: readonly string[],
): Buffer {
  const q = (s: string): string => quoteJSONString(s, true);
  const group = (name: string, files: readonly string[]): string =>
    `{"name":${q(name)},"files":[${files.map(q).join(",")}]}`;
  return Buffer.from(
    `{"jscpd":${q(ToolBin + "/jscpd/run-jscpd.js")},"root":${q("/snapshot")},"groups":[${group("source", source)},${group("test", test)}]}`,
  );
}

async function runClones(signal: AbortSignal, input: Input): Promise<Result> {
  const res: Result = { status: StatusCompleted };
  if (input.toolsetVolume === "") {
    return toolsetUnavailable(input, "jscpd");
  }
  const docker = input.docker;
  if (docker === null) {
    // Go dereferenced the nil driver here and panicked.
    throw new Error("no Docker driver is configured");
  }
  const [source, test] = cloneTargets(input.project);
  const helperIn = cloneHelperInput(source, test);

  res.command = ["node", "/jspf/clones.js", "/jspf/input.json"];
  let container: ContainerResult;
  try {
    container = await docker.runContainer(signal, {
      name: "clones",
      image: defaultNodeImageRef(),
      cmd: res.command,
      workDir: "/snapshot",
      network: input.network,
      mounts: [
        { volume: input.snapshotVolume, path: "/snapshot", readOnly: true },
        { volume: input.toolsetVolume, path: MountPath, readOnly: true },
      ],
      files: [
        { path: "/jspf/clones.js", mode: 0o644, content: clonesScript },
        { path: "/jspf/input.json", mode: 0o644, content: helperIn },
      ],
    });
  } catch (err) {
    return failedToRun(res, err);
  }
  const exit = container.exitCode;
  res.tool = { name: "jscpd", version: null, exit_code: exit };

  if (exit !== 0) {
    return helperFailed(res, "jscpd", container, 800, input.redactor);
  }
  const tooLarge = tooLargeResult(
    res,
    clonesID,
    input.context.id,
    "jscpd",
    "clones",
    container,
  );
  if (tooLarge !== undefined) {
    return tooLarge;
  }
  // A helper that exits cleanly but prints something else than its document
  // says nothing about the code: a tool problem, with the raw output kept.
  let out: CloneOutput;
  try {
    requireShape("the jscpd helper", container.stdout, cloneOutputShape);
    out = parseCloneOutput(container.stdout);
  } catch (err) {
    return unreadableResult(
      res,
      clonesID,
      input.context.id,
      "jscpd",
      "clones",
      container,
      err instanceof UnreadableOutput
        ? err.summary
        : "it is not the document the helper writes",
    );
  }
  return interpretClones(input, out);
}

/** clonesMaxFindings caps the Findings of one execution. */
export const clonesMaxFindings = 2000;

/** unreadableSummary is the fixed sentence for a report that cannot be read. */
function unreadableSummary(kind: string): string {
  return kind === "not_json"
    ? "its report is not valid JSON"
    : "its report does not have the shape jscpd documents";
}

/** FoundClone is a clone with the group of files it was found in. */
interface FoundClone {
  group: string;
  block: CloneBlock;
}

/** largestFirst orders clones by their size and then by where they are. */
function largestFirst(a: FoundClone, b: FoundClone): number {
  return (
    b.block.lines - a.block.lines ||
    b.block.tokens - a.block.tokens ||
    compareBytes(a.group, b.group) ||
    compareBytes(a.block.first.path, b.block.first.path) ||
    a.block.first.start - b.block.first.start ||
    compareBytes(a.block.second.path, b.block.second.path) ||
    a.block.second.start - b.block.second.start
  );
}

/**
 * interpretClones turns the helper's output into Findings, metrics and a
 * status. A scan in which every group failed is a tool_error, and one in which
 * only some failed is partial. A group whose report cannot be read is
 * tool_output_unreadable with the raw report kept (see tool_output.ts). The
 * Check keeps the clonesMaxFindings largest clones and says what it cut.
 */
export function interpretClones(input: Input, out: CloneOutput): Result {
  const res: Result = { status: StatusCompleted };
  res.tool = { name: "jscpd", version: out.version, exit_code: null };
  const tool = npmTool("jscpd");
  if (tool !== undefined) {
    res.contextTools = [
      { name: tool.name, version: tool.version, digest: tool.integrity },
    ];
  }

  const found: FoundClone[] = [];
  const metrics: Metric[] = [];
  const failed: string[] = [];
  const outputs = new ToolOutputs(clonesID, input.context.id);
  let read = 0;
  for (const g of out.groups) {
    const label = g.name === "test" ? "Test code" : "Source code";
    const metric = newMetric({
      name: metricDuplicationPercentPrefix + g.name,
      unit: "percent",
    });
    if (g.unreadable !== "") {
      metric.reason = `the jscpd report of the ${label} could not be read`;
      outputs.rejectFiles(
        "jscpd",
        "jscpd-" + (g.name === "test" ? "test" : "source"),
        [{ name: "report.json", content: Buffer.from(g.raw, "utf8") }],
        unreadableSummary(g.unreadable),
        label,
      );
    } else if (g.error !== "") {
      const text = redactedOneLineTail(input.redactor, g.error, 300);
      metric.reason = `jscpd failed on the ${label}: ${text}`;
      failed.push(`${label}: ${text}`);
    } else if (g.files === 0) {
      metric.reason = `the project has no ${label} JavaScript or TypeScript files`;
    } else {
      read++;
      outputs.answered();
      metric.value = g.percentage;
      for (const block of g.clones) {
        found.push({ group: g.name, block });
      }
    }
    metrics.push(metric);
  }
  // The largest clones are the ones worth a look, so they are the ones kept.
  found.sort(largestFirst);
  const cut = Math.max(0, found.length - clonesMaxFindings);
  found.length -= cut;
  const findings = found.map((f) => cloneFinding(input, f.group, f.block));
  findings.sort((a, b) =>
    compareBytes(a.fingerprint.value, b.fingerprint.value),
  );
  res.findings = findings;
  res.metrics = metrics;

  if (failed.length > 0) {
    if (read === 0 && outputs.unreadableCalls === 0) {
      res.status = StatusToolError;
      res.reasonCode = "jscpd_failed";
      res.reason =
        "jscpd failed on every group it scanned: " + failed.join("; ");
      return res;
    }
    res.status = StatusPartial;
    res.reasonCode = "check_could_not_run_on_some_files";
    res.reason = "jscpd failed for part of the project: " + failed.join("; ");
  }
  if (cut > 0) {
    res.limitations = [
      newLimitation({
        reason_code: findingsCut,
        check_id: clonesID,
        message: `The Report keeps the ${String(clonesMaxFindings)} largest clones of jscpd; ${String(cut)} more were found and are left out.`,
      }),
    ];
    if (res.status === StatusCompleted) {
      res.status = StatusPartial;
      res.reasonCode = findingsCut;
      res.reason = "jscpd found more clones than the Report keeps";
    }
  }
  outputs.apply(res);
  return res;
}

function cloneFinding(input: Input, group: string, b: CloneBlock): Finding {
  let a = b.first;
  let c = b.second;
  if (
    compareBytes(c.path, a.path) < 0 ||
    (c.path === a.path && c.start < a.start)
  ) {
    [a, c] = [c, a];
  }
  const rule = "clone." + group;
  const sum = createHash("sha256").update(b.fragment, "utf8").digest();
  const primary = input.location("primary", a.path, a.start, 0);
  primary.end = { line: a.end, column: null };
  const related = input.location("related", c.path, c.start, 0);
  related.end = { line: c.end, column: null };

  const msg = `${shownPath(a.path)} lines ${String(a.start)}-${String(a.end)} are duplicated in ${shownPath(c.path)} lines ${String(c.start)}-${String(c.end)} (${String(b.lines)} lines, ${String(b.tokens)} tokens).`;
  return newFinding({
    check_id: clonesID,
    context_id: input.context.id,
    rule_id: rule,
    fingerprint: newFingerprint(
      clonesID,
      rule,
      a.path,
      c.path + " " + sum.subarray(0, 8).toString("hex"),
    ),
    kind: KindHint,
    severity: SeverityNote,
    confidence: ConfidenceConfirmed,
    gate: false,
    title: "Duplicated code",
    message: msg,
    locations: [primary, related],
    evidence: [untrusted("tool_output", b.fragment, "jscpd")],
    reproduction: input.reproduction(clonesID),
    limitations: [],
  });
}
