import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ExitInterrupted, exitCode } from "../resultset/exitcode.ts";
import { finalize } from "../resultset/finalize.ts";
import { finding } from "../resultset/resultsettest/findings.testutil.ts";
import {
  hostile,
  stackTrace,
} from "../resultset/resultsettest/golden.testutil.ts";
import { minimal } from "../resultset/resultsettest/sample.testutil.ts";
import { cancelled } from "../resultset/resultsettest/states.testutil.ts";
import { TrustUntrusted } from "../resultset/types.ts";
import { newEvidence } from "../resultset/zero.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { InvalidReportError, write } from "./writer.ts";

// Seam B: three rules of the README's "Rules for processing the file
// automatically" that held in the code and were written nowhere (spec 22,
// finding M8). Each test drives a hand-built result set through the writer and
// reads what a user finds in the folder.

interface WrittenReport {
  run: { exit_code: number; status: string };
  summary: { gates: number };
  findings: {
    evidence: {
      kind: string;
      text: string;
      original_size: number | null;
      artifact_id: string | null;
    }[];
  }[];
  artifacts: { id: string; path: string }[];
}

function readReport(dir: string, name: string): WrittenReport {
  return JSON.parse(readFileSync(join(dir, name), "utf8")) as WrittenReport;
}

test("a cancelled Run with a Gate exits with 130 and its Report keeps the Gate", (t) => {
  const s = cancelled();
  assert.ok(
    s.findings.some((f) => f.gate),
    "the fixture holds a Gate",
  );
  assert.equal(exitCode(s), ExitInterrupted);

  const dir = join(tempDir(t), "run");
  write(dir, s, { json: true, markdown: true });
  const r = readReport(dir, "report.json");
  assert.equal(r.run.status, "cancelled");
  assert.equal(r.run.exit_code, 130);
  assert.equal(r.summary.gates, 1);
});

test("a stack trace of 40 frames is cut at 30 frames, with its size and the full text in an artifact", (t) => {
  const s = minimal();
  const f = finding("src/a.js", "Error in src/a.js", true);
  f.evidence = [
    newEvidence({
      kind: "stack_trace",
      text: stackTrace(40),
      origin: "mocha",
      trust: TrustUntrusted,
    }),
    newEvidence({
      kind: "stack_trace",
      text: stackTrace(30),
      origin: "mocha",
      trust: TrustUntrusted,
    }),
  ];
  s.findings = [f];
  finalize(s);

  const dir = join(tempDir(t), "run");
  write(dir, s, { json: true, markdown: false });
  const r = readReport(dir, "report.json");
  const [cut, whole] = r.findings[0]?.evidence ?? [];
  assert.ok(cut && whole);

  const frames = (text: string): number =>
    text.split("\n").filter((l) => l.trim().startsWith("at ")).length;
  assert.equal(frames(cut.text), 30, "frames kept of the 40-frame trace");
  assert.ok(cut.text.startsWith("Error: boom\n"), "the message line stays");
  assert.equal(cut.original_size, Buffer.byteLength(stackTrace(40)));
  const artifact = r.artifacts.find((a) => a.id === cut.artifact_id);
  assert.ok(artifact, "the cut item names the artifact with the full trace");
  assert.equal(
    readFileSync(join(dir, artifact.path), "utf8"),
    stackTrace(40),
    "the artifact holds all 40 frames",
  );

  assert.equal(frames(whole.text), 30, "a trace of 30 frames is kept whole");
  assert.equal(whole.original_size, null);
  assert.equal(whole.artifact_id, null);
});

test("an invalid Report keeps the exit code the Run would have had, not the 3 of the process", (t) => {
  const s = hostile();
  assert.equal(exitCode(s), 1, "the Run has a Gate");
  s.run.docker.cpus = -1; // the schema says 0 or more

  const dir = join(tempDir(t), "run");
  let error: unknown;
  try {
    write(dir, s, { json: true, markdown: true });
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof InvalidReportError);
  assert.deepEqual(readdirSync(dir), ["report.invalid.json"]);
  const kept = readReport(dir, "report.invalid.json");
  assert.equal(kept.run.exit_code, 1);
  assert.equal(kept.summary.gates, 1);
});
