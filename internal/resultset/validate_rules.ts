import { createHash } from "node:crypto";

import { quote } from "../gocompat/fmt.ts";
import { clean } from "../gocompat/path.ts";
import { utf8Length } from "../gocompat/strings.ts";
import { countFrames, evidenceKindStackTrace } from "./evidence.ts";
import { compareFindingKeys, completeness, sequenceID } from "./finalize.ts";
import { isReasonCode } from "./reason_codes.ts";
import {
  type Artifact,
  type Completeness,
  type Execution,
  EvidenceKinds,
  MaxEvidenceBytes,
  MaxStackFrames,
  ReasonDeselectedByFast,
  RunCancelled,
  RunIncomplete,
  type Set,
  TestFailed,
  TestNeverRun,
  TestPassed,
  TestSkipped,
  TestTodo,
} from "./types.ts";
import {
  examinedNothing,
  hasIncompleteCheck,
  hasLimitation,
  hasPackage,
  incompleteByLimitation,
  noPackageFound,
  nothingExamined,
} from "./run_limitations.ts";
import { completenessText, type Validator } from "./validate.ts";

const contextIDPattern = /^C-[0-9]{4,}$/;

// sequence checks that the IDs of one kind are PREFIX-0001, PREFIX-0002 and so
// on in list order, which is how finalize assigns them after sorting.
function sequence(
  v: Validator,
  prefix: string,
  kind: string,
  ids: readonly string[],
): void {
  ids.forEach((id, i) => {
    const want = sequenceID(prefix, i + 1);
    if (id !== want) {
      v.add(
        `${kind} number ${String(i + 1)} has ID ${quote(id)}, want ${quote(want)}`,
      );
    }
  });
}

export function idFormats(v: Validator, s: Set): void {
  sequence(
    v,
    "E",
    "execution",
    s.checks.map((e) => e.id),
  );
  sequence(
    v,
    "F",
    "finding",
    s.findings.map((f) => f.id),
  );
  sequence(
    v,
    "T",
    "test case",
    s.test_cases.map((t) => t.id),
  );
  sequence(
    v,
    "A",
    "artifact",
    s.artifacts.map((a) => a.id),
  );
  sequence(
    v,
    "M",
    "metric",
    s.metrics.map((m) => m.id),
  );
  for (const c of s.contexts) {
    if (!contextIDPattern.test(c.id)) {
      v.add(`context ID ${quote(c.id)} is not of the form C-0001`);
    }
  }
}

/**
 * locationPathProblem says why a location path may not be joined to a copy of
 * the project, or null when it may: it is not empty, is relative, uses "/" and
 * has no ".." segment and no backslash.
 */
function locationPathProblem(path: string): string | null {
  if (path === "") {
    return "is empty";
  }
  if (path.startsWith("/")) {
    return "is absolute";
  }
  if (path.includes("\\")) {
    return "has a backslash";
  }
  if (path.split("/").includes("..")) {
    return "has a .. segment";
  }
  return null;
}

const evidenceKinds: readonly string[] = EvidenceKinds;

/**
 * findingRules checks what a consumer relies on in every Finding: its location
 * paths are relative project paths, its Evidence items say where they came
 * from and what they are, and the Findings follow each other in the documented
 * order (Gate, severity, Check ID, path, line, rule). The IDs ascend in that
 * order: idFormats checks them against the position in the list.
 */
export function findingRules(v: Validator, s: Set): void {
  let previous: (typeof s.findings)[number] | undefined;
  for (const f of s.findings) {
    f.locations.forEach((l, k) => {
      const problem = locationPathProblem(l.path);
      if (problem !== null) {
        v.add(
          `finding ${f.id} locations[${String(k)}].path ${quote(l.path)} ${problem}`,
        );
      }
    });
    f.evidence.forEach((ev, k) => {
      const where = `finding ${f.id} evidence[${String(k)}]`;
      if (ev.origin === "") {
        v.add(`${where}.origin is empty`);
      }
      if (!evidenceKinds.includes(ev.kind)) {
        v.add(`${where}.kind ${quote(ev.kind)} is not an Evidence kind`);
      }
    });
    if (previous !== undefined && compareFindingKeys(previous, f) > 0) {
      v.add(
        `finding ${f.id} comes after ${previous.id} but sorts before it: Findings are in the order of Gate, severity, Check ID, path, line and rule`,
      );
    }
    previous = f;
  }
}

/** evidenceRules checks the caps on evidence and the bookkeeping of cut items. */
export function evidenceRules(v: Validator, s: Set): void {
  const artifacts = new Map<string, Artifact>();
  for (const a of s.artifacts) {
    artifacts.set(a.id, a);
  }
  let cut = 0;
  for (const f of s.findings) {
    f.evidence.forEach((ev, k) => {
      const where = `finding ${f.id} evidence ${String(k + 1)}`;
      const size = utf8Length(ev.text);
      if (size > MaxEvidenceBytes) {
        v.add(
          `${where} has ${String(size)} bytes, over the cap of ${String(MaxEvidenceBytes)}`,
        );
      }
      if (ev.kind === evidenceKindStackTrace) {
        const n = countFrames(ev.text);
        if (n > MaxStackFrames) {
          v.add(
            `${where} is a stack trace with ${String(n)} frames, over the cap of ${String(MaxStackFrames)}`,
          );
        }
      }
      if (ev.original_size === null) {
        return;
      }
      cut++;
      if (ev.original_size < size) {
        v.add(
          `${where} records an original size of ${String(ev.original_size)}, smaller than its text of ${String(size)} bytes`,
        );
      }
      if (ev.artifact_id === null) {
        v.add(`${where} was cut but names no artifact with the full text`);
        return;
      }
      const content = artifacts.get(ev.artifact_id)?.content ?? null;
      if (content !== null && content.length !== ev.original_size) {
        v.add(
          `${where} records an original size of ${String(ev.original_size)} but its artifact has ${String(content.length)} bytes`,
        );
      }
    });
  }
  if (s.report_completeness.truncated_evidence_items !== cut) {
    v.add(
      `report_completeness counts ${String(s.report_completeness.truncated_evidence_items)} truncated evidence items but ${String(cut)} are cut`,
    );
  }
}

const reportFiles = new globalThis.Set([
  "report.json",
  "report.md",
  "report.schema.json",
  "report.invalid.json",
]);

/**
 * artifactRules checks the artifact paths. Paths are compared without regard
 * to case: a case-insensitive file system writes two paths that differ only in
 * case into one file, and a path that differs from a Report file only in case
 * replaces it.
 */
export function artifactRules(v: Validator, s: Set): void {
  const paths = new Map<string, { id: string; path: string }>();
  for (const a of s.artifacts) {
    const p = a.path;
    if (
      p === "" ||
      p.startsWith("/") ||
      p.includes("\\") ||
      clean(p) !== p ||
      p === ".." ||
      p.startsWith("../")
    ) {
      v.add(
        `artifact ${a.id} has the path ${quote(p)}, which is not a clean relative path inside the report folder`,
      );
    } else if (reportFiles.has(p.toLowerCase())) {
      v.add(`artifact ${a.id} would overwrite ${p.toLowerCase()}`);
    }
    const folded = p.toLowerCase();
    const other = paths.get(folded);
    if (other !== undefined) {
      v.add(
        other.path === p
          ? `artifacts ${other.id} and ${a.id} share the path ${quote(p)}`
          : `artifacts ${other.id} and ${a.id} have paths that differ only in case: ${quote(other.path)} and ${quote(p)}`,
      );
    }
    paths.set(folded, { id: a.id, path: p });
    if (a.content !== null) {
      const sum = createHash("sha256").update(a.content).digest("hex");
      if (sum !== a.sha256 || a.content.length !== a.size) {
        v.add(`artifact ${a.id} does not match its recorded SHA-256 and size`);
      }
    }
  }
}

export function testCaseRules(v: Validator, s: Set): void {
  for (const t of s.test_cases) {
    switch (t.outcome as string) {
      case TestPassed:
        v.add(
          `test case ${t.id} passed, so it belongs in an artifact and not in the list`,
        );
        break;
      case TestNeverRun:
        if (t.never_run_reason === null || t.never_run_reason === "") {
          v.add(`test case ${t.id} never ran but gives no reason`);
        }
        break;
      case TestFailed:
      case TestSkipped:
      case TestTodo:
        if (t.never_run_reason !== null) {
          v.add(
            `test case ${t.id} has a never-run reason but the outcome ${quote(t.outcome)}`,
          );
        }
        break;
      default:
        v.add(`test case ${t.id} has unknown outcome ${quote(t.outcome)}`);
    }
  }
}

/** consistency checks the rules that tie one part of the set to another. */
export function consistency(v: Validator, s: Set): void {
  const execByID = new Map<string, Execution>();
  for (const e of s.checks) {
    execByID.set(e.id, e);
  }
  // The schema's enum says which codes exist but not which one is wrong; this
  // rule names it.
  for (const e of s.checks) {
    if (e.reason_code !== null && !isReasonCode(e.reason_code)) {
      v.add(
        `execution ${e.id} has the reason code ${quote(e.reason_code)}, which is not on the list of reason codes`,
      );
    }
  }
  s.limitations.forEach((l, i) => {
    if (!isReasonCode(l.reason_code)) {
      v.add(
        `limitations[${String(i)}] has the reason code ${quote(l.reason_code)}, which is not on the list of reason codes`,
      );
    }
  });
  const limitations = new globalThis.Set<string>(
    s.limitations.map((l) => l.reason_code),
  );
  for (const f of s.findings) {
    // A Finding names the reason codes of the Limitations that qualify it,
    // and the Report says what each one is.
    for (const code of f.limitations) {
      if (!limitations.has(code)) {
        v.add(
          `finding ${f.id} refers to Limitation ${quote(code)}, but the Report has no Limitation with that reason code`,
        );
      }
    }
    const e = execByID.get(f.execution_id);
    if (e !== undefined) {
      if (e.context_id !== f.context_id) {
        v.add(
          `finding ${f.id} is in context ${f.context_id} but its execution ${e.id} is in ${e.context_id}`,
        );
      }
      if (e.check_id !== f.check_id) {
        v.add(
          `finding ${f.id} is of Check ${f.check_id} but its execution ${e.id} is of ${e.check_id}`,
        );
      }
    }
  }
  const [scope, standard] = completeness(s);
  if (!sameCompleteness(scope, s.summary.scope_completeness)) {
    v.add(
      `summary.scope_completeness ${completenessText(s.summary.scope_completeness)} does not match the executions ${completenessText(scope)}`,
    );
  }
  if (!sameCompleteness(standard, s.summary.standard_completeness)) {
    v.add(
      `summary.standard_completeness ${completenessText(s.summary.standard_completeness)} does not match the executions ${completenessText(standard)}`,
    );
  }
  const planned = s.summary.planned_catalog_entries;
  if (!Number.isInteger(planned) || planned < 0) {
    v.add(
      `summary.planned_catalog_entries is ${String(planned)}, not a count of Catalog entries`,
    );
  }
  if (s.run.status !== RunCancelled) {
    // A selected Check that applies and did not complete makes the Run
    // incomplete, and so does a Limitation of the Run itself (nothing was
    // examined, or no package).
    const byChecks = hasIncompleteCheck(s);
    const incomplete = byChecks || incompleteByLimitation(s);
    if (incomplete !== (s.run.status === RunIncomplete)) {
      v.add(
        `run.status is ${quote(s.run.status)} but selected Checks incomplete is ${String(byChecks)}` +
          (incompleteByLimitation(s)
            ? `, and the Report has the Limitation ${nothingExamined} or ${noPackageFound}, which make a Run incomplete`
            : ""),
      );
    }
  }
  if (examinedNothing(s) !== hasLimitation(s, nothingExamined)) {
    v.add(
      examinedNothing(s)
        ? `no selected Check applies, but the Report has no Limitation ${nothingExamined}`
        : `the Report has the Limitation ${nothingExamined}, but a selected Check applies`,
    );
  }
  if (hasLimitation(s, noPackageFound) && hasPackage(s)) {
    v.add(
      `the Report has the Limitation ${noPackageFound}, but a Context is a package`,
    );
  }
  if (!hasPackage(s) && !hasLimitation(s, noPackageFound)) {
    v.add(
      `limitations: no Context is a package, but the Report has no Limitation ${noPackageFound}`,
    );
  }
  for (const e of s.checks) {
    if (
      e.reason_code === ReasonDeselectedByFast &&
      (e.selected || !s.selection.fast)
    ) {
      v.add(
        `execution ${e.id} is deselected by --fast but selected is ${String(e.selected)} and selection.fast is ${String(s.selection.fast)}`,
      );
    }
  }
  const effective = new globalThis.Set(s.selection.effective_checks);
  for (const id of s.selection.deselected_checks) {
    if (effective.has(id)) {
      v.add(`Check ${id} is both effective and deselected`);
    }
  }
}

function sameCompleteness(a: Completeness, b: Completeness): boolean {
  if (
    a.required !== b.required ||
    a.completed !== b.completed ||
    (a.ratio === null) !== (b.ratio === null)
  ) {
    return false;
  }
  return a.ratio === null || a.ratio === b.ratio;
}
