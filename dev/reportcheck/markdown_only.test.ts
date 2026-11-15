// The three modes of reportcheck (spec 22, finding M9): a folder that a Run
// with --format markdown wrote has no report.json, and -markdown-only checks
// it by report.md alone.
import assert from "node:assert/strict";
import {
  appendFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, type TestContext, test } from "node:test";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import { goldenSets } from "../../internal/resultset/helpers.testutil.ts";
import { write } from "../../internal/writer/writer.ts";
import { main } from "./main.ts";

class Capture extends Writable {
  text = "";
  override _write(
    chunk: Buffer,
    _enc: BufferEncoding,
    done: (err?: Error | null) => void,
  ): void {
    this.text += chunk.toString("utf8");
    done();
  }
}

function run(args: string[]): { exitCode: number; stderr: string } {
  const stderr = new Capture();
  const exitCode = main(args, stderr);
  return { exitCode, stderr: stderr.text };
}

// markdownFolder is the folder of a Run with --format markdown: the golden
// set "hostile" has artifacts of three kinds, and its report.md lists them.
function markdownFolder(t: TestContext): string {
  const dir = join(tempDir(t), "run");
  const set = goldenSets().hostile;
  assert.ok(set);
  write(dir, set, { json: false, markdown: true });
  return dir;
}

function artifactFiles(dir: string): string[] {
  return readdirSync(join(dir, "artifacts"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((f) => f.includes("."))
    .sort();
}

function problems(dir: string, ...flags: string[]): string[] {
  const r = run([...flags, dir]);
  assert.equal(r.exitCode, 1, r.stderr);
  return r.stderr
    .replaceAll(dir, "<dir>")
    .split("\n")
    .filter((l) => l !== "");
}

describe("a folder that a Run with --format markdown wrote", () => {
  test("is refused without a flag, because report.json is missing", (t) => {
    const dir = markdownFolder(t);
    assert.ok(
      problems(dir).includes("reportcheck: report.json is missing from <dir>"),
    );
  });

  test("passes with -markdown-only", (t) => {
    const dir = markdownFolder(t);
    assert.deepEqual(run(["-markdown-only", dir]), {
      exitCode: 0,
      stderr: "",
    });
  });

  test("fails when report.md is empty", (t) => {
    const dir = markdownFolder(t);
    writeFileSync(join(dir, "report.md"), "\n");
    assert.deepEqual(problems(dir, "-markdown-only"), [
      "reportcheck: report.md is empty",
    ]);
  });

  test("fails when report.md names no run ID", (t) => {
    const dir = markdownFolder(t);
    const text = readFileSync(join(dir, "report.md"), "utf8");
    writeFileSync(join(dir, "report.md"), text.replace(/^- Run ID: .*\n/m, ""));
    assert.deepEqual(problems(dir, "-markdown-only"), [
      "reportcheck: report.md names no run ID",
    ]);
  });

  test("fails when the run ID is empty", (t) => {
    const dir = markdownFolder(t);
    const text = readFileSync(join(dir, "report.md"), "utf8");
    writeFileSync(
      join(dir, "report.md"),
      text.replace(/^- Run ID: .*$/m, "- Run ID: ``"),
    );
    assert.deepEqual(problems(dir, "-markdown-only"), [
      "reportcheck: report.md names no run ID",
    ]);
  });

  test("fails when a listed artifact is missing", (t) => {
    const dir = markdownFolder(t);
    const [first] = artifactFiles(dir);
    assert.ok(first);
    rmSync(join(dir, "artifacts", first));
    const lines = problems(dir, "-markdown-only");
    assert.deepEqual(lines, [
      `reportcheck: artifacts/${first} is missing from <dir>`,
    ]);
  });

  test("fails when an artifact differs from what report.md records", (t) => {
    const dir = markdownFolder(t);
    const [first] = artifactFiles(dir);
    assert.ok(first);
    appendFileSync(join(dir, "artifacts", first), "x");
    const lines = problems(dir, "-markdown-only");
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0] ?? "", /^reportcheck: artifacts\/.* has \d+ bytes/);
  });

  test("fails when a file in artifacts is not listed", (t) => {
    const dir = markdownFolder(t);
    writeFileSync(join(dir, "artifacts", "stray.txt"), "stray");
    assert.deepEqual(problems(dir, "-markdown-only"), [
      "reportcheck: artifacts/stray.txt is in <dir> but report.md does not list it",
    ]);
  });

  test("fails when report.json is present", (t) => {
    const dir = markdownFolder(t);
    writeFileSync(join(dir, "report.json"), "{}\n");
    assert.deepEqual(problems(dir, "-markdown-only"), [
      "reportcheck: report.json is in <dir>, but a folder of a Run with --format markdown holds none",
    ]);
  });

  test("fails when the folder holds a report.invalid.json", (t) => {
    const dir = markdownFolder(t);
    writeFileSync(join(dir, "report.invalid.json"), "{}\n");
    const lines = problems(dir, "-markdown-only");
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0] ?? "", /report\.invalid\.json is in <dir>/);
  });

  test("fails when report.md is missing", (t) => {
    const dir = markdownFolder(t);
    rmSync(join(dir, "report.md"));
    assert.deepEqual(problems(dir, "-markdown-only"), [
      "reportcheck: report.md is missing from <dir>",
    ]);
  });

  test("does not take quoted project text for a line of the artifact list", (t) => {
    const dir = markdownFolder(t);
    appendFileSync(
      join(dir, "report.md"),
      "| - A99: [gone.txt](artifacts/gone.txt) (text/plain, 1 bytes, SHA-256 `" +
        "0".repeat(64) +
        "`)\n",
    );
    assert.equal(run(["-markdown-only", dir]).exitCode, 0);
  });
});

describe("the modes of the command line", () => {
  test("-json-only and -markdown-only together are a usage error", (t) => {
    const dir = markdownFolder(t);
    const r = run(["-json-only", "-markdown-only", dir]);
    assert.equal(r.exitCode, 2);
    assert.equal(
      r.stderr,
      "reportcheck: -json-only and -markdown-only exclude each other\nusage: reportcheck [-json-only | -markdown-only] <report-folder>\n",
    );
  });

  test("-markdown-only=false is the default mode", (t) => {
    const dir = markdownFolder(t);
    const r = run(["-markdown-only=false", dir]);
    assert.equal(r.exitCode, 1, "the default mode expects report.json");
  });

  test("the usage text names the modes", () => {
    assert.equal(
      run(["-h"]).stderr,
      "usage: reportcheck [-json-only | -markdown-only] <report-folder>\n",
    );
  });
});
