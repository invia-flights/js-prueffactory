// Helpers of the Seam A tests of artifacts.structured with the stand-in docker:
// a Run of only that Check on a project of the files a test states, and the
// Findings of the Check as the Report holds them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

/** pkg is the package.json that every project of these tests has. */
export const pkg = '{"name":"x","version":"1.0.0","private":true}\n';

/** RawFinding is a Finding of report.json, with the fields these tests read. */
export interface RawFinding {
  rule_id: string | null;
  gate: boolean;
  severity: string;
  message: string;
  locations: { path: string; start: { line: number; column: number } | null }[];
}

/** structuredRun runs only artifacts.structured on a project of these files. */
export async function structuredRun(
  t: TestContext,
  files: Record<string, string>,
): Promise<StandInRun> {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": pkg, ...files });
  return standInRun(t, ["test", dir, "--only", "artifacts.structured"]);
}

/** structuredFindings are the Findings of artifacts.structured in the Report. */
export function structuredFindings(r: StandInRun): RawFinding[] {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { findings: (RawFinding & { check_id: string })[] };
  return raw.findings.filter((f) => f.check_id === "artifacts.structured");
}

/** findingFor is the Finding of artifacts.structured at the path. */
export function findingFor(r: StandInRun, path: string): RawFinding {
  const f = structuredFindings(r).find((x) => x.locations[0]?.path === path);
  assert.ok(
    f,
    `no Finding for ${path}: ${JSON.stringify(structuredFindings(r))}`,
  );
  return f;
}

/** pathsWithFindings are the paths of the Findings, in the Report's order. */
export function pathsWithFindings(r: StandInRun): string[] {
  return structuredFindings(r).map((f) => f.locations[0]?.path ?? "");
}
