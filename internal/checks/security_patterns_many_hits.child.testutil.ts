// A child process for the test of security_patterns_many_hits.test.ts: it reads
// a semgrep report of very many hits of the project in argv[2] (the report is
// the file argv[3]) the way security.patterns does, under the heap limit the
// test gives the process, and prints what it kept and how long it took.
import { readFileSync } from "node:fs";

import { discover } from "../discovery/discovery.ts";
import { Input } from "./input.ts";
import { keptFindings, readSemgrep } from "./security_patterns_reports.ts";

const [dir, reportPath] = process.argv.slice(2);
if (dir === undefined || reportPath === undefined) {
  throw new Error("usage: <project folder> <semgrep report>");
}
const project = discover(dir);
const context = project.contexts[0];
if (context === undefined) {
  throw new Error("no context");
}
const input = new Input({
  project,
  context,
  snapshotDir: dir,
  originalPath: dir,
});

const start = performance.now();
const reading = readSemgrep(input, readFileSync(reportPath));
const kept = keptFindings(input, reading.hits, 2000);
process.stdout.write(
  JSON.stringify({
    kept: kept.findings.length,
    cut: kept.cut,
    firstLine: kept.findings[0]?.locations[0]?.start?.line,
    lastLine:
      kept.findings[kept.findings.length - 1]?.locations[0]?.start?.line,
    ms: performance.now() - start,
  }),
);
