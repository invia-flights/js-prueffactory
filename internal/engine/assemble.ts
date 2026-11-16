// Building the result set from what the Run collected (Go: assemble.go).
import { readFileSync } from "node:fs";

import { apply as applyBenchmark, measure } from "../benchmark/benchmark.ts";

import {
  catalog,
  CatalogVersion,
  ExecutionProfile,
  Planned,
} from "../checks/catalog.ts";
import { outsideReadLimitations } from "../checks/readcap.ts";
import type { Selection } from "../checks/selection.ts";
import type { Project } from "../discovery/discovery.ts";
import { appendAll } from "../gocompat/append.ts";
import { second } from "../gocompat/time.ts";
import { findingsCut } from "../resultset/reason_codes.ts";
import {
  hasPackage,
  noPackageFound,
  runLimitation,
} from "../resultset/run_limitations.ts";
import {
  BenchmarkNotRequested,
  type Context,
  IsolationNotProbed,
  type Producer,
  RunCancelled,
  RunCompleted,
  type Set as ResultSet,
} from "../resultset/types.ts";
import { FormatID, SchemaVersion } from "../resultset/types.ts";
import { finalize } from "../resultset/resultset.ts";
import { newSet } from "../resultset/zero.ts";
import type { Snapshot } from "../snapshot/snapshot.ts";
import { version as toolsetVersion } from "../toolset/all.ts";
import { elapsedMs, parallelism } from "./budget.ts";
import type { RunState } from "./engine.ts";
import { prerequisitesRun } from "./prerequisites.ts";
import { redactSet } from "./redaction.ts";
import { registryDataDate } from "./registrydate.ts";
import { reportServices } from "./services.ts";
import { markFileClasses, probedTestFilesOf } from "./testcode.ts";
import { recordContextTools } from "./tools.ts";
import { repairTrustedText } from "./trusted_text.ts";

let build: Producer | undefined;

/**
 * producer names the build from the package's own package.json: its version,
 * and as vcs_revision the commit the packaging step stamped into it (Go read
 * it from the binary's build information), and as vcs_dirty whether the
 * packaging step was told to pack a tree with uncommitted changes. Sources
 * run directly carry no stamp, so vcs_revision is null and vcs_dirty false
 * there.
 */
export function producer(): Producer {
  if (build === undefined) {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version?: unknown; vcsRevision?: unknown; vcsDirty?: unknown };
    build = {
      name: "js-prueffactory",
      version: String(manifest.version),
      vcs_revision:
        typeof manifest.vcsRevision === "string" && manifest.vcsRevision !== ""
          ? manifest.vcsRevision
          : null,
      vcs_dirty: manifest.vcsDirty === true,
    };
  }
  return { ...build };
}

// Go's runtime.GOOS and runtime.GOARCH for Node's names.
const goArch: Readonly<Record<string, string>> = {
  x64: "amd64",
  ia32: "386",
  arm64: "arm64",
  arm: "arm",
};

/** contextOf is the Report's part of a discovered Context, as a copy. */
function contextOf(c: Context): Context {
  return {
    id: c.id,
    kind: c.kind,
    path: c.path,
    node: c.node,
    npm_version: c.npm_version,
    tools: [...c.tools],
    limits: c.limits,
  };
}

/**
 * assemble builds the result set from what the Run collected. Executions,
 * Findings and metrics still carry temporary keys; finalize replaces them.
 */
export async function assemble(
  r: RunState,
  signal: AbortSignal,
  snap: Snapshot,
  proj: Project,
  sel: Selection,
): Promise<ResultSet> {
  const cfg = r.cfg;
  // The duration is measured on the monotonic clock and finished_at is
  // started_at plus it, so a wall clock that was set during the Run cannot
  // give a negative duration or a Run that ends before it began.
  const duration = elapsedMs(cfg.startMono);
  const finished = new Date(cfg.start.getTime() + duration);

  const s = newSet({
    format: FormatID,
    schema_version: SchemaVersion,
    producer: producer(),
  });
  s.run.id = cfg.runID;
  s.run.command = cfg.command;
  s.run.started_at = cfg.start;
  s.run.finished_at = finished;
  s.run.duration_ms = duration;
  s.run.budget_seconds = Number(cfg.budget / second);
  s.run.budget_source = cfg.budgetSource;
  s.run.status = RunCompleted;
  s.run.host = {
    os: process.platform,
    arch: goArch[process.arch] ?? process.arch,
  };
  s.source = {
    original_path: cfg.original,
    snapshot_algorithm: snap.algorithm,
    snapshot_hash: snap.hash,
    file_count: snap.fileCount,
    git: r.git,
    original_unchanged: !r.unverified && r.changed.length === 0,
    changed_paths: r.changed,
    excluded_paths: snap.excluded,
  };
  s.profiles = {
    catalog_version: CatalogVersion,
    execution_profile: ExecutionProfile,
    benchmark_profile: null,
    toolset_version: toolsetVersion(),
  };
  s.selection = {
    only: sel.only,
    exclude: sel.exclude,
    effective_checks: sel.effective,
    deselected_checks: sel.deselected,
    prerequisites_run: prerequisitesRun(r),
    is_standard_scope: sel.isStandardScope,
    fast: sel.fast,
  };
  s.summary.network_isolation = IsolationNotProbed;
  s.summary.planned_catalog_entries = catalog().filter(
    (e) => e.status === Planned,
  ).length;
  s.benchmark.status = BenchmarkNotRequested;
  if (cfg.dockerInfo !== null) {
    s.run.docker = {
      server_version: cfg.dockerInfo.serverVersion,
      api_version: cfg.dockerInfo.apiVersion,
      cpus: cfg.dockerInfo.cpus,
      memory_bytes: cfg.dockerInfo.memoryBytes,
      parallel_checks: parallelism(
        cfg.dockerInfo.cpus,
        cfg.dockerInfo.memoryBytes,
      ).checks,
    };
  }
  if (r.isolation !== "") {
    s.summary.network_isolation = r.isolation;
  }
  if (r.cancelled || signal.aborted) {
    s.run.status = RunCancelled;
  }
  s.contexts = proj.contexts.map(contextOf);
  s.run.registry_data_date = registryDataDate(r.results);
  appendAll(s.limitations, r.snapLimits);
  appendAll(s.limitations, r.limitations);
  for (const res of r.results) {
    s.checks.push(res.exec);
    appendAll(s.findings, res.findings);
    appendAll(s.metrics, res.metrics);
    appendAll(s.limitations, res.limitations);
    appendAll(s.artifacts, res.artifacts);
    appendAll(s.test_cases, res.testCases);
    const inv = res.inventory;
    if (inv !== null) {
      appendAll(s.inventory.suppressions, inv.suppressions);
      appendAll(s.inventory.size, inv.size);
      appendAll(s.inventory.tests, inv.tests);
      appendAll(s.inventory.test_suites, inv.test_suites);
      appendAll(s.inventory.test_files, inv.test_files);
      appendAll(s.inventory.moved_test_files, inv.moved_test_files);
    }
  }
  // A Check that cut its Findings at its cap says so with the Limitation
  // findings_cut, so the Report does not hold every Finding the Run found.
  s.report_completeness.all_findings_included = !r.results.some((res) =>
    res.limitations.some((l) => l.reason_code === findingsCut),
  );
  // The Run writes the file hashes itself: no Check's Inventory holds them.
  appendAll(s.inventory.file_hashes, r.fileHashes);
  markFileClasses(proj, probedTestFilesOf(r, proj), s.findings);
  const [services, serviceLimits] = reportServices(r.results, proj, r.redactor);
  s.services = services;
  appendAll(s.limitations, serviceLimits);
  // The Snapshot keeps no link out of the project, so a read that the
  // guarded reader refuses for leaving it is a second line of defence at work.
  appendAll(s.limitations, outsideReadLimitations(snap.dir));
  for (const pkg of proj.packages) {
    for (const l of pkg.limitations) {
      s.limitations.push({
        reason_code: l.reason_code,
        message: l.message,
        check_id: null,
        path: pkg.path === "." ? "package.json" : `${pkg.path}/package.json`,
      });
    }
  }
  if (!hasPackage(s)) {
    // A folder without package.json is not empty for the tool (secrets, size
    // and suppressions apply), but no package was examined.
    s.limitations.push(runLimitation(noPackageFound));
  }
  recordContextTools(s.contexts, r.results);
  // The scorer reads what the Checks measured, before redaction can rewrite
  // any of it: no text of the project, registered as a secret or not, can
  // change a part. The Benchmark section is attached after finalize.
  r.measured = r.cfg.command === "benchmark" ? measure(s) : null;
  // Redaction comes first: a secret is replaced whole before any text is cut.
  await redactSet(r, s, signal);
  s.report_completeness.trusted_text_repaired = repairTrustedText(
    s,
    r.log,
    r.redactor,
  );
  return s;
}

/**
 * finishReport brings the assembled result set into its final shape: it
 * finalizes the set and, for the benchmark command, attaches the Benchmark
 * section.
 */
export function finishReport(r: RunState, s: ResultSet): void {
  finalize(s);
  if (r.cfg.command === "benchmark") {
    // The score reads the finished Report and changes nothing in it but
    // the benchmark section. The exit code stays what the Checks decided.
    if (r.measured === null) {
      // assemble measures every benchmark Run before redaction. Scoring the
      // redacted set instead would let project text move a part.
      throw new Error(
        "internal error: the benchmark Run has no measured parts",
      );
    }
    applyBenchmark(s, r.measured);
  }
}
