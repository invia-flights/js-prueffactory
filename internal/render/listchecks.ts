// The output of `list-checks`, as JSON and as Markdown.
import type {
  ListedBlocked,
  ListedCheck,
  ListedComposeProblem,
  ListedContext,
  ListedHostUse,
  ListedInitService,
  ListedService,
  ListedSuite,
  Listing,
} from "../checks/listing.ts";
import { Implemented } from "../checks/catalog.ts";
import { ListingShape } from "../checks/listing.ts";
import type { InitEvidence } from "../discovery/init_services.ts";
import {
  initClassText,
  initCriterionText,
  initEvidenceText,
} from "../discovery/init_services.ts";
import { marshal } from "../gocompat/json.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { cell, cellCode, code, joinCode, reasonCell, yesNo } from "./escape.ts";

/**
 * listChecksJSON renders the output of `list-checks --format json` as Go's
 * json.Encoder with SetEscapeHTML(false) and SetIndent("", "  ") wrote it.
 */
export function listChecksJSON(l: Listing): Uint8Array {
  return Buffer.from(
    marshal(l, ListingShape, { indent: "  ", escapeHTML: false }) + "\n",
    "utf8",
  );
}

/**
 * listChecksMarkdown renders the output of `list-checks`: one table row per
 * Check of the Catalog.
 */
export function listChecksMarkdown(l: Listing): Uint8Array {
  let b = "# js-prueffactory list-checks\n\n";
  b += `Catalog ${code(l.catalog_version)}, execution profile ${code(l.execution_profile)}.`;
  if (l.only.length > 0) {
    b += ` Only: ${joinCode(l.only)}.`;
  }
  if (l.exclude.length > 0) {
    b += ` Exclude: ${joinCode(l.exclude)}.`;
  }
  if (l.fast) {
    b += " With `--fast`: the Checks skipped by `--fast` are not selected.";
  }
  b += "\n\n";
  b +=
    "| Check | Family | Status | Can fire Gates | Benchmark area | Skipped by `--fast` | Selected | Applicability |\n";
  b += "|---|---|---|---|---|---|---|---|\n";
  for (const c of l.checks) {
    b += `| ${cellCode(c.id)} | ${cell(c.family)} | ${cell(c.status)} | ${yesNo(c.can_fire_gates)} | ${cell(c.benchmark_area)} | ${yesNo(c.skipped_by_fast)} | ${yesNo(c.selected)} | ${applicabilityCell(c)} |\n`;
  }
  b += listedPrerequisites(l.prerequisites);
  b += listedSummary(l.checks);
  b += listedContexts(l.contexts);
  b += listedLimitations(l.contexts);
  b += listedFileClasses(l.contexts);
  b += listedServiceRefs(l.contexts);
  b += listedSuites(l.contexts);
  b += listedGeneratorScripts(l.contexts);
  b += listedComposeProblems(l.compose_problems);
  b += listedServices(l.services);
  return Buffer.from(b, "utf8");
}

// listedSummary is the line under the table (and under the prerequisites) that counts the Checks and the
// states of the implemented ones, per Context. An unsupported Check is counted
// on its own, not as an applicable one.
function listedSummary(checks: readonly ListedCheck[]): string {
  const counts = new Map<string, number>();
  let implemented = 0;
  for (const c of checks) {
    if (c.status === Implemented) {
      implemented++;
    }
    for (const a of c.applicability) {
      counts.set(a.applicability, (counts.get(a.applicability) ?? 0) + 1);
    }
  }
  const n = (state: string): string => String(counts.get(state) ?? 0);
  return (
    `\nSummary: ${String(checks.length)} Checks, ${String(implemented)} implemented. ` +
    `Per Context: ${n("applicable")} applicable, ${n("not_applicable")} not applicable, ` +
    `${n("unsupported")} unsupported, ${n("unknown")} unknown, ${n("tool_error")} tool error.\n`
  );
}

// listedPrerequisites is the line under the table that names the Checks the
// Run adds to the Selection, or "" when it adds none.
function listedPrerequisites(ids: readonly string[]): string {
  if (ids.length === 0) {
    return "";
  }
  return `\nPrerequisites that run although they are not selected: ${joinCode(ids)}.\n`;
}

// listedComposeProblems is the table of the compose files that were not read,
// with the first error and its line, or "" when every file was read. The error
// is shown text of the project, so it is escaped like any reason.
function listedComposeProblems(
  problems: readonly ListedComposeProblem[],
): string {
  if (problems.length === 0) {
    return "";
  }
  let b = "\nCompose files that could not be read:\n\n";
  b += "| File | Line | First error | More errors |\n";
  b += "|---|---|---|---|\n";
  for (const p of problems) {
    const line = p.line === 0 ? "-" : String(p.line);
    b += `| ${cellCode(p.path)} | ${line} | ${reasonCell(p.error)} | ${String(p.more)} |\n`;
  }
  return b;
}

// listedFileClasses is the table of the number of files of each File class per
// Context, or "" when the project has no file.
function listedFileClasses(contexts: readonly ListedContext[]): string {
  const rows: string[] = [];
  for (const c of contexts) {
    if (c.file_classes.every((f) => f.files === 0)) {
      continue;
    }
    rows.push(
      `| ${cell(c.id)} | ${cellCode(c.path)} | ${c.file_classes.map((f) => String(f.files)).join(" | ")} |`,
    );
  }
  if (rows.length === 0) {
    return "";
  }
  const names = contexts[0]?.file_classes.map((f) => f.class) ?? [];
  return (
    "\nFile classes:\n\n" +
    `| Context | Path | ${names.map((n) => cell(n)).join(" | ")} |\n` +
    `|---|---|${names.map(() => "---").join("|")}|\n` +
    rows.map((r) => r + "\n").join("")
  );
}

// listedServiceRefs is the table of the Services that the env files or Test
// code of a package name, or "" when no package names one.
function listedServiceRefs(contexts: readonly ListedContext[]): string {
  const rows: string[] = [];
  for (const c of contexts) {
    for (const r of c.service_refs) {
      rows.push(
        `| ${cell(c.id)} | ${cellCode(c.path)} | ${cellCode(r.service)} | ${cellCode(r.file)} | ${String(r.line)} |`,
      );
    }
  }
  if (rows.length === 0) {
    return "";
  }
  return (
    "\nServices named by the env files and Test code of a package:\n\n" +
    "| Context | Path | Service | File | Line |\n" +
    "|---|---|---|---|---|\n" +
    rows.map((r) => r + "\n").join("")
  );
}

// listedServices is the table of the compose services, or "" when the project
// has none. Names, files and commands come from the project, so they are
// escaped.
function listedServices(services: readonly ListedService[]): string {
  if (services.length === 0) {
    return "";
  }
  let b = "\nCompose services:\n\n";
  b += "| Service | File | Family | Status | Note |\n";
  b += "|---|---|---|---|---|\n";
  for (const s of services) {
    const family = s.family === "" ? "-" : cell(s.family);
    const status = s.blocked
      ? "blocked"
      : s.started
        ? "started"
        : "not started";
    let note = s.reason === "" ? "-" : reasonCell(s.reason);
    if (s.init_service !== null) {
      // The reason it is not started says the same as the criteria.
      note = initServiceNote(s.init_service, s.evidence);
    } else if (s.class !== "") {
      note = `${note === "-" ? "" : note + ". "}${initClassText(s.class)}.`;
    }
    if (s.used_as_host.length > 0) {
      note = `${note === "-" ? "" : note + " "}${hostUseNote(s.used_as_host)}`;
    }
    if (s.also_defined_in.length > 0) {
      note = `${note === "-" ? "" : note + " "}Also defined in ${s.also_defined_in.map(cellCode).join(", ")}.`;
    }
    b += `| ${cellCode(s.name)} | ${cellCode(s.file)} | ${family} | ${status} | ${note} |\n`;
  }
  return b;
}

// hostUseNote says which packages use a service as a host and where the
// evidence is, so that the reader sees which Suites a Run would mark.
function hostUseNote(uses: readonly ListedHostUse[]): string {
  const parts = uses.map(
    (u) =>
      `package ${cellCode(u.path)} (${cellCode(u.file)} line ${String(u.line)})`,
  );
  return `Used as a host by ${parts.join(", ")}: the Suites of ${uses.length === 1 ? "that package are" : "those packages are"} marked.`;
}

// initServiceNote says what an Init service runs and prepares, why its image
// counts as the project's own and why its command ends by itself.
function initServiceNote(
  i: ListedInitService,
  evidence: readonly InitEvidence[],
): string {
  const command = i.command === "" ? "no command" : cellCode(i.command);
  const prepares = i.prepares.map(cellCode).join(", ");
  const because = i.criteria.map(initCriterionText).join(" and ");
  const ends = evidence.map(initEvidenceText).join("; ");
  return `Init service: runs ${command} and prepares ${prepares}. Its image is the project's own: ${because}. Evidence that its command ends by itself: ${ends}.`;
}

// listedContexts is the table of Contexts with their Node runtime. Paths,
// versions and reasons come from the project, so they are escaped.
function listedContexts(contexts: readonly ListedContext[]): string {
  let b = "\nContexts:\n\n";
  b += "| Context | Path | Node | Source | Not checked |\n";
  b += "|---|---|---|---|---|\n";
  for (const c of contexts) {
    let node = "-";
    let source = "-";
    let notChecked = "-";
    if (c.node !== null) {
      node = cell(c.node.version + " " + c.node.variant);
      source = cell(c.node.source);
      if (c.node.not_checked_versions.length > 0) {
        notChecked = cell(c.node.not_checked_versions.join("; "));
      }
    } else if (c.node_unsupported !== "") {
      node = "unsupported - " + reasonCell(c.node_unsupported);
    }
    b += `| ${cell(c.id)} | ${cellCode(c.path)} | ${node} | ${source} | ${notChecked} |\n`;
  }
  return b;
}

// listedLimitations is the table of the gaps Discovery found in what it read,
// per Context, or "" when there are none. The text is fixed, and the code is
// escaped like any cell.
function listedLimitations(contexts: readonly ListedContext[]): string {
  const rows: string[] = [];
  for (const c of contexts) {
    for (const l of c.limitations) {
      rows.push(
        `| ${cell(c.id)} | ${cellCode(l.reason_code)} | ${reasonCell(l.message)} |`,
      );
    }
  }
  if (rows.length === 0) {
    return "";
  }
  return (
    "\nLimitations of Discovery:\n\n" +
    "| Context | Limitation | Note |\n" +
    "|---|---|---|\n" +
    rows.map((r) => r + "\n").join("")
  );
}

// applicabilityCell lists the Applicability per Context, with the reason
// where there is one. Paths and reasons may hold project text, so they are
// escaped.
function applicabilityCell(c: ListedCheck): string {
  if (c.applicability.length === 0) {
    return "-";
  }
  return c.applicability
    .map((a) => {
      const where =
        a.kind === "package" ? "package " + cellCode(a.path) : "project";
      let s = `${where} (${cell(a.context_id)}): ${cell(a.applicability)}`;
      if (a.reason !== "") {
        s += " - " + reasonCell(a.reason);
      }
      return s;
    })
    .join("; ");
}

// listedSuites is the table of the test suites of every package that has
// tests, in the order they run, or "" when no package has tests. Script text
// and arguments come from the project, so they are escaped.
function listedSuites(contexts: readonly ListedContext[]): string {
  const rows: string[] = [];
  for (const c of contexts) {
    const t = c.tests;
    if (t === null) {
      continue;
    }
    if (t.unsupported !== null) {
      rows.push(
        `| ${cell(c.id)} | - | - | unsupported - ${reasonCell(t.unsupported.reason)} | - | - |`,
      );
      continue;
    }
    for (const s of t.suites) {
      rows.push(
        `| ${cell(c.id)} | ${cellCode(s.origin)} | ${cell(s.runner)} | ${cellCode(suiteArguments(s))} | ${s.command.length === 0 ? "-" : cellCode(s.command.join(" "))} | ${blockedCell(s.blocked)} |`,
      );
    }
    for (const l of t.left_out) {
      rows.push(
        `| ${cell(c.id)} | - | - | left out: ${cellCode(l.step)} in ${cellCode(l.script)} (${leftOutNote(l.kind)}) | - | - |`,
      );
    }
  }
  if (rows.length === 0) {
    return "";
  }
  return (
    "\nTest suites:\n\n" +
    "| Context | Suite | Runner | Arguments | Command the Run starts | Blocked |\n" +
    "|---|---|---|---|---|---|\n" +
    rows.map((r) => r + "\n").join("")
  );
}

// listedGeneratorScripts is the table of the scripts schema.drift runs, per
// package, or "" when no package has one. The texts are shown ones, and the
// values of the variables a command sets are not shown.
function listedGeneratorScripts(contexts: readonly ListedContext[]): string {
  const rows: string[] = [];
  for (const c of contexts) {
    for (const g of c.generator_scripts) {
      const command = [
        ...g.env.map((n) => n + "=…"),
        "node",
        g.file,
        ...g.args,
      ].join(" ");
      rows.push(
        `| ${cell(c.id)} | ${cellCode(c.path)} | ${cellCode(g.name)} | ${cellCode(command)} |`,
      );
    }
  }
  if (rows.length === 0) {
    return "";
  }
  return (
    "\nGenerator scripts (schema.drift runs these):\n\n" +
    "| Context | Path | Script | Command |\n" +
    "|---|---|---|---|\n" +
    rows.map((r) => r + "\n").join("")
  );
}

// leftOutNote says in a row of the Suites table which Check covers a step
// that is not run.
function leftOutNote(kind: string): string {
  switch (kind) {
    case "type-check":
      return "a type check that writes no file; the type Checks cover it";
    case "format-check":
      return "a format check that changes no file";
    default:
      return "lint.existing covers it";
  }
}

// blockedCell says in a row of the Suites table why the Run ends the Suite
// blocked, with the reason of the Run, or "-" when it does not.
function blockedCell(b: ListedBlocked | null): string {
  return b === null
    ? "-"
    : `blocked (${cellCode(b.reason_code)}): ${reasonCell(b.reason)}`;
}

// suiteArguments is the environment variables and arguments of a suite as one
// line.
function suiteArguments(s: ListedSuite): string {
  const parts: string[] = [];
  const env = s.env ?? new Map<string, string>();
  for (const k of sortStrings([...env.keys()])) {
    parts.push(k + "=" + (env.get(k) ?? ""));
  }
  return [...parts, ...s.args].join(" ");
}
