import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

import { discover } from "../discovery/discovery.ts";
import { watchFileReads } from "../testkit/fileread.testutil.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { Input } from "./input.ts";
import { addHitsOf } from "./security_patterns_opener.ts";
import {
  keptFindings,
  readSemgrep,
  type ScannedHit,
  semgrepReport,
} from "./security_patterns_reports.ts";

// security.patterns on a file with very many hits: each file is read and
// split once, and the Findings of the hits over the cap are never built.

const run = promisify(execFile);

// A file is opened once to read its lines, and once to hash it for the
// file_sha256 of the Locations of its Findings.
const opensPerFile = 2;

function projectOf(t: TestContext, files: Record<string, string>): Input {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": '{"name":"root"}', ...files });
  const project = discover(dir);
  const context = project.contexts[0];
  assert.ok(context);
  return new Input({
    project,
    context,
    snapshotDir: dir,
    originalPath: dir,
  });
}

interface SemgrepHit {
  path: string;
  line: number;
}

function semgrepOutput(hits: readonly SemgrepHit[]): string {
  return JSON.stringify({
    results: hits.map((h) => ({
      check_id: "jspf.eval-non-literal",
      path: "/code/" + h.path,
      start: { line: h.line, col: 1 },
      end: { line: h.line, col: 12 },
      extra: {
        message: "Code is evaluated from a value that is not a literal.",
      },
    })),
    errors: [],
  });
}

// evalLines is a source file of n lines, each of which the rule matches.
function evalLines(n: number): string {
  let out = "";
  for (let i = 1; i <= n; i++) out += `eval(x${String(i)});\n`;
  return out;
}

test("5,000 hits in one file read the file once and keep the first 2,000 in order", (t) => {
  const input = projectOf(t, { "src/app.js": evalLines(5000) });
  const reads = watchFileReads(t, "src/app.js");
  const built = t.mock.method(input, "location");
  const hits: SemgrepHit[] = [];
  for (let i = 1; i <= 5000; i++) hits.push({ path: "src/app.js", line: i });

  const reading = readSemgrep(input, Buffer.from(semgrepOutput(hits)));
  const kept = keptFindings(input, reading.hits, 2000);

  assert.equal(kept.findings.length, 2000);
  assert.equal(kept.cut, 3000);
  // A Finding has a Location: the ones over the cap are not built at all.
  assert.equal(built.mock.callCount(), 2000);
  assert.deepEqual(
    kept.findings.map((f) => f.locations[0]?.start?.line),
    Array.from({ length: 2000 }, (_, i) => i + 1),
  );
  const f = kept.findings[41];
  assert.equal(f?.evidence[0]?.text, "eval(x42);");
  const opens = [...reads.opens().entries()].filter(([p]) =>
    p.endsWith("src/app.js"),
  );
  assert.equal(opens.length, 1);
  assert.ok(
    (opens[0]?.[1] ?? 0) <= opensPerFile,
    "the file is opened once to read it and once to hash it, not once per hit",
  );
});

test("hits spread over 500 files read each file once, whatever the order of the hits", (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 500; i++) {
    files[`src/f${String(i)}.js`] = evalLines(10);
  }
  const input = projectOf(t, files);
  const reads = watchFileReads(t, ".js");
  // Round robin over the files: the hits of one file never follow each other.
  const hits: SemgrepHit[] = [];
  for (let line = 1; line <= 10; line++) {
    for (let i = 0; i < 500; i++) {
      hits.push({ path: `src/f${String(i)}.js`, line });
    }
  }

  const reading = readSemgrep(input, Buffer.from(semgrepOutput(hits)));
  const kept = keptFindings(input, reading.hits, 2000);

  assert.equal(kept.findings.length, 2000);
  assert.equal(kept.cut, 3000);
  const opens = [...reads.opens().entries()].filter(([p]) =>
    p.includes("/src/f"),
  );
  assert.equal(opens.length, 500);
  for (const [p, n] of opens) {
    assert.ok(n <= opensPerFile, `${p} is opened ${String(n)} times`);
  }
});

test("the Findings kept are the same on every read, and the cut is counted over the hits left after the merge", (t) => {
  const input = projectOf(t, { "src/app.js": evalLines(30) });
  const hits: SemgrepHit[] = [];
  for (let i = 1; i <= 30; i++) hits.push({ path: "src/app.js", line: i });
  const out = Buffer.from(semgrepOutput(hits));

  const a = keptFindings(input, readSemgrep(input, out).hits, 10);
  const b = keptFindings(input, readSemgrep(input, out).hits, 10);

  assert.equal(a.cut, 20);
  assert.deepEqual(
    a.findings.map((f) => f.fingerprint),
    b.findings.map((f) => f.fingerprint),
  );
  // The uncut reading of the same report starts with the same Findings.
  const [all] = semgrepReport(input, out);
  assert.deepEqual(
    a.findings.map((f) => f.fingerprint),
    all.slice(0, 10).map((f) => f.fingerprint),
  );
});

test("30,000 hits in one 269 KB file are read within 512 MB of heap in a few seconds", async (t) => {
  const n = 30_000;
  const source = evalLines(n).slice(0, 269_000);
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": '{"name":"root"}', "src/app.js": source });
  const lines = source.split("\n").length - 1;
  const hits: SemgrepHit[] = [];
  for (let i = 0; i < n; i++) {
    hits.push({ path: "src/app.js", line: (i % lines) + 1 });
  }
  const report = join(tempDir(t), "semgrep.json");
  writeFileSync(report, semgrepOutput(hits));

  const { stdout } = await run(
    process.execPath,
    [
      "--max-old-space-size=512",
      join(
        import.meta.dirname,
        "security_patterns_many_hits.child.testutil.ts",
      ),
      dir,
      report,
    ],
    { timeout: 120_000 },
  );

  const got = JSON.parse(stdout) as {
    kept: number;
    cut: number;
    firstLine: number;
    lastLine: number;
    ms: number;
  };
  assert.equal(got.kept, 2000);
  assert.equal(got.cut, n - 2000);
  assert.equal(got.firstLine, 1);
  assert.equal(got.lastLine, 2000);
  // About a second is measured; the limit is the five seconds of the ticket.
  assert.ok(got.ms < 5000, `${String(got.ms)} ms`);
});

test("an njsscan hit and a tool-owned hit of the same weakness at one spot are one Finding that names both rules", (t) => {
  const input = projectOf(t, { "src/a.js": "md5(x);\n" });
  const hit = (rule: string, tool: string): ScannedHit => ({
    rule,
    path: "src/a.js",
    line: 1,
    col: 1,
    endLine: 1,
    endCol: 6,
    message: "m of " + rule,
    description: "d",
    matched: "md5(x);",
    tool,
    ordinal: 1,
  });

  const kept = keptFindings(
    input,
    [
      hit("njsscan/node_md5", "njsscan"),
      hit("prueffactory/weak-hash-md5-sha1", "semgrep"),
    ],
    2000,
  );

  assert.equal(kept.cut, 0);
  assert.equal(kept.findings.length, 1);
  const f = kept.findings[0];
  assert.ok(f);
  assert.equal(f.rule_id, "prueffactory/weak-hash-md5-sha1");
  assert.match(
    f.message,
    /The njsscan rule njsscan\/node_md5 matched the same code and is merged into this Finding\.$/,
  );
});

test("the second scan adds only the hits of the rewritten files that the first did not find", () => {
  const hit = (path: string, line: number): ScannedHit => ({
    rule: "prueffactory/eval-non-literal",
    path,
    line,
    col: 1,
    endLine: line,
    endCol: 5,
    message: "m",
    description: "d",
    matched: "",
    tool: "semgrep",
    ordinal: 1,
  });

  const got = addHitsOf(
    [hit("src/a.js", 1), hit("src/b.js", 1)],
    [hit("src/a.js", 1), hit("src/a.js", 2), hit("src/b.js", 2)],
    new Set(["src/a.js"]),
  );

  assert.deepEqual(
    got.map((h) => `${h.path}:${String(h.line)}`),
    ["src/a.js:1", "src/b.js:1", "src/a.js:2"],
  );
});

test("a matched line that is cut inside a multi-byte character is cut back to the start of it", (t) => {
  const input = projectOf(t, {
    "src/app.js": "a" + "é".repeat(300) + "\n",
  });

  const [got] = semgrepReport(
    input,
    Buffer.from(semgrepOutput([{ path: "src/app.js", line: 1 }])),
  );

  const text = got[0]?.evidence[0]?.text ?? "";
  assert.ok(text.endsWith("..."), text);
  assert.ok(!text.includes("�"), "the cut text is valid UTF-8");
  // 399 bytes of the line, cut back from the middle of a character, and "...".
  assert.equal(Buffer.byteLength(text), 399 + 3);
});
