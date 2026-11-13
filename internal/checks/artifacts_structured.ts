// artifacts.structured parses every .json, .jsonc, .yaml and .yml file of the project
// on the host-side Snapshot copy (Go: artifacts_structured.go). It is native
// and starts no container. A file that does not parse is a Gate, an error
// without a Gate in Documentation (its errors there stay errors), or a note in
// Test data. A JSON file of a tool the table of json_comments.ts does not know
// that parses once its comments are removed is the warning json-with-comments.
// Build output and the templates/ folders of Helm charts are skipped and
// listed.
import type { File, Project } from "../discovery/discovery.ts";
import {
  BuildOutput,
  classifierOf,
  Documentation,
  TestData,
} from "../discovery/discovery.ts";
import { base, dir } from "../gocompat/path.ts";
import { compareBytes, sortStrings } from "../gocompat/strings.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import {
  Applicable,
  ConfidenceConfirmed,
  ConfidenceLikely,
  type Finding,
  KindDefect,
  type Limitation,
  NotApplicable,
  SeverityError,
  SeverityNote,
  SeverityWarning,
  StatusCompleted,
  StatusPartial,
} from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import { type Check, register } from "./check.ts";
import { type Input, type Result, untrusted } from "./input.ts";
import { tooLargeLimitation } from "./readcap.ts";
import { shownPath } from "./shown_text.ts";
import {
  type ParseError,
  ruleInvalidJSON,
  ruleInvalidYAML,
  ruleJSONWithComments,
  structuredKindOf,
} from "./structured_parse.ts";
import { targetIndex } from "./target_index.ts";
import { buildOutputRoot } from "./syntax_parse.ts";
import { appendAll } from "../gocompat/append.ts";

export {
  type ParseError,
  parseStructured,
  ruleInvalidJSON,
  ruleInvalidYAML,
  ruleJSONWithComments,
  type StructuredKind,
  structuredKindOf,
  yamlParseError,
} from "./structured_parse.ts";

export const structuredID = "artifacts.structured";
const reasonHelmTemplate = "helm_templates_skipped";

export const artifactsStructured: Check = {
  applicability(p, c) {
    if (c.package !== null) {
      return [
        NotApplicable,
        "artifacts.structured examines the whole project, and this is a package Context",
      ];
    }
    const [checked] = structuredTargets(p);
    if (checked.length === 0) {
      return [
        NotApplicable,
        "the project has no JSON or YAML files outside Build output and Helm templates",
      ];
    }
    return [Applicable, ""];
  },

  run(_signal, input) {
    return Promise.resolve(runStructured(input));
  },
};

register(structuredID, artifactsStructured);

function runStructured(input: Input): Result {
  const [checked, build, helm] = structuredTargets(input.project);
  const findings: Finding[] = [];
  const limitations = structuredLimitations(build, helm, input.project);
  const res: Result = { status: StatusCompleted, findings, limitations };

  const unreadable: string[] = [];
  const tooLarge: string[] = [];
  const index = targetIndex(input.project);
  for (const f of checked) {
    const facts = index.file(f.path);
    switch (facts.kind) {
      case "not_regular":
        continue;
      case "too_large":
        tooLarge.push(f.path);
        continue;
      case "unreadable":
        unreadable.push(shownPath(f.path) + ": " + facts.message);
        continue;
      case "read":
        if (facts.parseError !== null) {
          findings.push(structuredFinding(input, f, facts.parseError));
        }
    }
  }
  // Array.prototype.sort is stable, as Go's sort.SliceStable.
  findings.sort((a, b) =>
    compareBytes(a.locations[0]?.path ?? "", b.locations[0]?.path ?? ""),
  );

  appendAll(limitations, tooLargeLimitation(structuredID, tooLarge));
  if (unreadable.length > 0) {
    res.status = StatusPartial;
    res.reasonCode = "check_could_not_run_on_some_files";
    res.reason = `${String(unreadable.length)} of ${String(checked.length)} files could not be read, for example ${unreadable[0] ?? ""}`;
  }
  return res;
}

const kindWord: Readonly<Record<string, string>> = {
  [ruleInvalidJSON]: "JSON",
  [ruleInvalidYAML]: "YAML",
};

function structuredFinding(input: Input, f: File, perr: ParseError): Finding {
  if (perr.rule === ruleJSONWithComments) {
    return commentsFinding(input, f, perr);
  }
  const inTestData = f.class === TestData;
  const inDocumentation = f.class === Documentation;
  const word = kindWord[perr.rule] ?? "";
  const finding = newFinding({
    check_id: structuredID,
    context_id: input.context.id,
    rule_id: perr.rule,
    fingerprint: newFingerprint(structuredID, perr.rule, f.path, perr.message),
    kind: KindDefect,
    severity: SeverityError,
    confidence: ConfidenceConfirmed,
    gate: true,
    in_test_data: inTestData,
    title:
      perr.rule === ruleInvalidYAML
        ? "YAML file does not parse"
        : "JSON file does not parse",
    message: `The file is not valid ${word}, so a tool that reads it will fail.${trailingCommaNote(perr)}`,
    locations: [input.location("primary", f.path, perr.line, perr.column)],
    evidence: [
      untrusted("tool_output", perr.message, "artifacts.structured parser"),
    ],
    reproduction: input.reproduction(structuredID),
    limitations: [],
  });
  if (inTestData) {
    finding.severity = SeverityNote;
    finding.gate = false;
    finding.message = `The file is not valid ${word}. Test data may be invalid on purpose, so this is only a note.${trailingCommaNote(perr)}`;
  } else if (inDocumentation) {
    finding.gate = false;
    finding.message = `The file is not valid ${word}. It lies in Documentation, which the service does not load, so this is an error without a Gate.${trailingCommaNote(perr)}`;
  }
  return finding;
}

/**
 * commentsFinding is the warning for a config file of a tool the table of
 * JSON files with comments does not know, which is valid JSON only without
 * its comments. The tool cannot tell whether the reader of that tool accepts
 * them, so there is no Gate. In Test data it is a note, as every Finding of
 * the Check is.
 */
function commentsFinding(input: Input, f: File, perr: ParseError): Finding {
  const inTestData = f.class === TestData;
  return newFinding({
    check_id: structuredID,
    context_id: input.context.id,
    rule_id: ruleJSONWithComments,
    fingerprint: newFingerprint(
      structuredID,
      ruleJSONWithComments,
      f.path,
      perr.message,
    ),
    kind: KindDefect,
    severity: inTestData ? SeverityNote : SeverityWarning,
    confidence: ConfidenceLikely,
    gate: false,
    in_test_data: inTestData,
    title: "JSON file holds comments",
    message:
      "The file is valid JSON only without its comments. It looks like the configuration file of a tool that is not in the table of known readers, and the tool does not know whether the reader of that tool accepts comments.",
    locations: [input.location("primary", f.path, perr.line, perr.column)],
    evidence: [
      untrusted("tool_output", perr.message, "artifacts.structured parser"),
    ],
    reproduction: input.reproduction(structuredID),
    limitations: [],
  });
}

/**
 * trailingCommaNote says what a file whose reader strips comments but not
 * trailing commas fails on, when a trailing comma is the cause.
 */
function trailingCommaNote(perr: ParseError): string {
  return perr.trailingComma === true
    ? " The file may hold comments, but a trailing comma is not allowed in it."
    : "";
}

function structuredLimitations(
  build: readonly File[],
  helm: ReadonlyMap<string, number>,
  project: Project,
): Limitation[] {
  const out: Limitation[] = [];
  const classifier = classifierOf(project);
  const counts = new Map<string, number>();
  for (const f of build) {
    const r = buildOutputRoot(f.path, classifier);
    counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  for (const r of sortStrings([...counts.keys()])) {
    out.push({
      reason_code: "build_output_skipped",
      message: `${String(counts.get(r))} JSON or YAML file(s) not examined because they are Build output`,
      check_id: structuredID,
      path: r,
    });
  }
  for (const d of sortStrings([...helm.keys()])) {
    out.push({
      reason_code: reasonHelmTemplate,
      message: `${String(helm.get(d))} file(s) in a Helm chart's templates folder not examined, because repository.helm covers them`,
      check_id: structuredID,
      path: d,
    });
  }
  return out;
}

/**
 * structuredTargets splits the project's files into the ones to parse, the
 * Build output files that are skipped, and the files below Helm templates/
 * folders that are skipped, counted per folder.
 */
export function structuredTargets(
  p: Project,
): [checked: File[], build: File[], helm: Map<string, number>] {
  const checked: File[] = [];
  const build: File[] = [];
  const helm = new Map<string, number>();
  const templates = helmTemplateFolders(p.files);
  for (const f of p.files) {
    if (structuredKindOf(f.path) === "none") {
      continue;
    }
    const folder = containingFolder(templates, f.path);
    if (folder !== "") {
      helm.set(folder, (helm.get(folder) ?? 0) + 1);
      continue;
    }
    if (f.class === BuildOutput) {
      build.push(f);
      continue;
    }
    checked.push(f);
  }
  return [checked, build, helm];
}

/**
 * helmTemplateFolders returns the templates/ folder of every folder that
 * holds a Chart.yaml, as project-relative paths.
 */
function helmTemplateFolders(files: readonly File[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (base(f.path) !== "Chart.yaml") {
      continue;
    }
    const d = dir(f.path);
    out.push(d === "." ? "templates" : d + "/templates");
  }
  return out;
}

/** containingFolder returns the folder of the list that holds file, or "". */
function containingFolder(folders: readonly string[], file: string): string {
  for (const d of folders) {
    if (
      file.length > d.length &&
      file.startsWith(d) &&
      file[d.length] === "/"
    ) {
      return d;
    }
  }
  return "";
}
