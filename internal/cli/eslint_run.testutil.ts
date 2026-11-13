// What the Seam A tests of lint.existing share when they let the stand-in
// docker answer for ESLint: the three containers of a run, the artifact text
// of its Execution and the stderr that a real ESLint printed (the samples in
// internal/checks/testdata/eslint, named by version and case).
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import type { Full } from "./suites.testutil.ts";
import type { StandInRun } from "./standin_run.testutil.ts";

const samples = join(import.meta.dirname, "..", "checks", "testdata", "eslint");

/** recordedESLint is the text of a file of the recorded ESLint samples. */
export function recordedESLint(file: string): string {
  return readFileSync(join(samples, file), "utf8");
}

/** eslintSample is the stderr that a real ESLint of the version printed for a case. */
export function eslintSample(version: string, name: string): string {
  return recordedESLint(`${version}-stderr-${name}.txt`);
}

/** eslintContainers answer the version query, the ESLint run and the copy of the result file. */
export function eslintContainers(
  version: string,
  run: ContainerAnswer,
  files: Record<string, string> = {},
): ContainerAnswer[] {
  return [
    {
      match: { cmd: "node_modules/eslint/package.json" },
      stdout: `${version}\n`,
    },
    { match: { cmd: "eslint.js --format json" }, ...run },
    // The copy of the result file out of the tool's folder.
    { match: { mount: "/jspf-lint:ro" }, files },
  ];
}

/**
 * artifactTextOf is the text of an artifact of the Check, by the end of its
 * path, or null when the Report has none.
 */
export function artifactTextOf(
  r: StandInRun,
  s: Full,
  check: string,
  name: string,
): string | null {
  const a = s.artifacts.find(
    (x) => x.check_id === check && x.path.endsWith(name),
  );
  return a === undefined
    ? null
    : readFileSync(join(r.reportDir, a.path), "utf8");
}
