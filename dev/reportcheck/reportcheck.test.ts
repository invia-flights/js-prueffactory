import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import {
  shiftOfCurrentGolden,
  type UpgradedText,
  upgradeGoText,
} from "../../internal/resultset/goreport.testutil.ts";
import { minimal } from "../../internal/resultset/resultsettest/sample.testutil.ts";
import { write } from "../../internal/writer/writer.ts";
import { check, checkFiles, main } from "./main.ts";
import { type FolderCase, oracle } from "./oracle.testutil.ts";

const golden = fileURLToPath(
  new URL("../../internal/writer/testdata/golden", import.meta.url),
);

function writeReport(t: TestContext, markdown = true): string {
  const dir = join(tempDir(t), "run");
  write(dir, minimal(), { json: true, markdown });
  return dir;
}

function replaceInReport(dir: string, from: string, to: string): void {
  const file = join(dir, "report.json");
  const data = readFileSync(file, "utf8");
  assert.ok(data.includes(from), `fixture does not contain ${from}`);
  writeFileSync(file, data.replace(from, to));
}

// Go: TestAWrittenReportIsAccepted.
test("a written Report is accepted", (t) => {
  assert.deepEqual(check(writeReport(t)), []);
});

// Go: TestMissingReportFilesAreProblems.
test("missing report files are problems", (t) => {
  const dir = writeReport(t);
  rmSync(join(dir, "report.md"));
  assert.match(check(dir).join("\n"), /report\.md/);
});

// Go: TestAReportThatBreaksTheSchemaIsRejected.
test("a Report that breaks the schema is rejected", (t) => {
  const dir = writeReport(t);
  writeFileSync(join(dir, "report.json"), `{"format":"nope"}`);
  assert.notDeepEqual(check(dir), []);
});

// Go: TestAReportThatIsNotJSONIsRejected.
test("a Report that is not JSON is rejected", (t) => {
  const dir = writeReport(t);
  writeFileSync(join(dir, "report.json"), "not json");
  assert.notDeepEqual(check(dir), []);
});

// Go: TestAConsistencyViolationIsRejected. A second Context with the same ID
// as the first still fits the schema but breaks the unique-ID rule.
test("a consistency violation is rejected", (t) => {
  const dir = writeReport(t);
  replaceInReport(dir, `"C-0002"`, `"C-0001"`);
  assert.notDeepEqual(check(dir), []);
});

// Spec 19 (finding N5): json.Unmarshal names the first error in document order.
// The schema accepts both, a whole number written as 1000.0 for an integer
// field and a timestamp with a lower-case t; the Go types refuse both. The
// type error comes first in the document and is the one reported, the same
// with the two swapped.
describe("the first error in document order is reported", () => {
  const typeError =
    "report.json cannot be read: json: cannot unmarshal number 1000.0 into Go struct field Set.run.duration_ms of type int64";
  const timeError = `report.json cannot be read: parsing time "2026-10-25t10:15:00Z" as "2006-01-02T15:04:05Z07:00": cannot parse "t10:15:00Z" as "T"`;

  test("a type error before a bad timestamp is the one reported", (t) => {
    const dir = writeReport(t, false);
    replaceInReport(
      dir,
      `"started_at": "2026-10-25T10:15:00Z",`,
      `"duration_ms": 1000.0,\n    "started_at": "2026-10-25t10:15:00Z",`,
    );
    assert.deepEqual(checkFiles(dir, false), [typeError]);
  });

  test("a bad timestamp before a type error is the one reported", (t) => {
    const dir = writeReport(t, false);
    replaceInReport(
      dir,
      `"started_at": "2026-10-25T10:15:00Z",`,
      `"started_at": "2026-10-25t10:15:00Z",\n    "duration_ms": 1000.0,`,
    );
    assert.deepEqual(checkFiles(dir, false), [timeError]);
  });
});

// Go: TestAJSONOnlyReportIsAcceptedWhenTheMarkdownIsNotExpected. A Run with
// --format json writes no report.md. The checker can be told so, and then
// validates report.json alone.
test("a JSON-only Report is accepted when the Markdown is not expected", (t) => {
  const dir = writeReport(t, false);
  assert.notDeepEqual(
    check(dir),
    [],
    "a folder without report.md was accepted although both files are expected",
  );
  assert.deepEqual(checkFiles(dir, false), []);
});

// Spec 15 (finding M1): a location without Snapshot content has a null hash.
// The hashes that are present are still checked.
describe("the file hash of a location", () => {
  const hash = `"file_sha256": "${"ab".repeat(32)}"`;
  function goldenCopy(t: TestContext): string {
    const dir = join(tempDir(t), "run");
    cpSync(join(golden, "hostile"), dir, { recursive: true });
    return dir;
  }
  test("null is accepted", (t) => {
    const dir = goldenCopy(t);
    replaceInReport(dir, hash, `"file_sha256": null`);
    assert.deepEqual(check(dir), []);
  });
  for (const bad of ['""', '"abc"', '"' + "AB".repeat(32) + '"', "7"]) {
    test(`${bad.slice(0, 12)} is rejected`, (t) => {
      const dir = goldenCopy(t);
      replaceInReport(dir, hash, `"file_sha256": ${bad}`);
      assert.match(check(dir).join("\n"), /file_sha256/);
    });
  }
});

// Spec 20 (finding S1): the checker rejects a score, or the score of an area,
// that lies outside its range. The Go build accepted a changed score of an
// area and rejected a changed score or range only for other reasons, so the
// four oracle cases of this kind were dropped from the oracle and are stated
// here with the messages of this build.
describe("a score outside its range is rejected", () => {
  function changed(
    t: TestContext,
    change: (b: BenchmarkDoc) => void,
  ): string[] {
    const dir = join(tempDir(t), "run");
    cpSync(join(golden, "benchmark-pass"), dir, { recursive: true });
    const file = join(dir, "report.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as {
      benchmark: BenchmarkDoc;
    };
    change(doc.benchmark);
    writeFileSync(file, JSON.stringify(doc, null, 2));
    return check(dir);
  }
  interface BenchmarkDoc {
    score: number;
    range: { low: number; high: number };
    areas: { score: number; range: { low: number; high: number } }[];
  }

  test("the golden Report is accepted", (t) => {
    assert.deepEqual(
      changed(t, () => undefined),
      [],
    );
  });
  test("a changed score", (t) => {
    const problems = changed(t, (b) => {
      b.score = 1;
    });
    assert.deepEqual(problems, [
      "benchmark score 1.0 is outside its range 80.6 to 80.6",
      "benchmark area contributions add up to 80.6, not to the score 1.0",
    ]);
  });
  test("a changed end of the range", (t) => {
    const problems = changed(t, (b) => {
      b.range.high = 1;
    });
    assert.deepEqual(problems, [
      "benchmark range 80.6 to 1 is not inside 0 to 100 or is upside down",
      "benchmark score 80.6 is outside its range 80.6 to 1.0",
    ]);
  });
  test("a changed score of an area", (t) => {
    const problems = changed(t, (b) => {
      const a = b.areas[0];
      assert.ok(a);
      a.score = 1;
    });
    assert.deepEqual(problems, [
      "benchmark area tests score 1.0 is outside its range 87.5 to 87.5",
    ]);
  });
  test("a changed end of the range of an area", (t) => {
    const problems = changed(t, (b) => {
      const a = b.areas[0];
      assert.ok(a);
      a.range.high = 1;
    });
    assert.deepEqual(problems, [
      "benchmark area tests score 87.5 is outside its range 87.5 to 1.0",
      "/benchmark/areas/0/range: area tests has the range 87.5 to 1, which is not inside 0 to 100 or is upside down",
    ]);
  });
});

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

// folder builds the report folder of an oracle case: a golden folder of
// internal/writer, or a base Report of the oracle, with the case's file
// operations applied.
function folder(t: TestContext, c: FolderCase): string {
  const dir = join(tempDir(t), "run");
  const base = oracle.bases[c.base];
  // The Go build wrote the schema 0.4.0: its base Report is read as the
  // the current schema holds it, and the byte offsets of the cases move with it.
  let upgraded: UpgradedText;
  if (base === undefined) {
    cpSync(join(golden, c.base), dir, { recursive: true });
    // The offsets of the cases were recorded in the golden Reports of the Go
    // build: the field parallel_checks, which they did not have, moves them.
    const text = readFileSync(join(dir, "report.json"), "utf8");
    upgraded = { text, shift: shiftOfCurrentGolden(text) };
  } else {
    upgraded = upgradeGoText(base);
    mkdirSync(dir);
    writeFileSync(join(dir, "report.json"), upgraded.text);
    writeFileSync(join(dir, "report.md"), "# Report\n");
  }
  for (const op of c.ops ?? []) {
    const path = join(dir, op.file);
    const replacement =
      op.newBase64 === undefined
        ? Buffer.from(op.new ?? "", "utf8")
        : Buffer.from(op.newBase64, "base64");
    switch (op.op) {
      case "remove":
        rmSync(path);
        break;
      case "mkdir":
        mkdirSync(path);
        break;
      case "write":
        writeFileSync(path, op.content ?? "");
        break;
      case "replace": {
        const data = readFileSync(path);
        const at = data.indexOf(op.old ?? "");
        assert.ok(at >= 0, `${c.name}: ${String(op.old)} not in ${op.file}`);
        writeFileSync(
          path,
          Buffer.concat([
            data.subarray(0, at),
            replacement,
            data.subarray(at + Buffer.byteLength(op.old ?? "")),
          ]),
        );
        break;
      }
      case "splice": {
        const data = readFileSync(path);
        const shift = upgraded.shift;
        writeFileSync(
          path,
          Buffer.concat([
            data.subarray(0, shift(op.start ?? 0)),
            replacement,
            data.subarray(
              op.end === undefined ? data.length : shift(op.end, true),
            ),
          ]),
        );
        break;
      }
    }
  }
  return dir;
}

// The oracle names the additional properties of an object in the order of a
// Go map walk, which is random; the TypeScript build names them in document
// order.
function sameProblem(go: string, ts: string): boolean {
  const props = (m: string) =>
    m.replace(
      /^(.*: additional properties )(.*)( not allowed)$/,
      (_all, head: string, list: string, tail: string) =>
        head + list.split(", ").sort().join(", ") + tail,
    );
  return props(go) === props(ts);
}

describe("report folders are judged as the Go command judged them", () => {
  test("the oracle was recorded from the freeze commit", () => {
    assert.equal(
      oracle.recordedFrom,
      "238e07f66d8cafab24ef363cb79e207bd48babd8",
    );
  });
  for (const c of oracle.folders) {
    test(c.name, (t) => {
      const dir = folder(t, c);
      const want = c.problems ?? [];
      const got = checkFiles(dir, !c.jsonOnly).map((p) =>
        p.replaceAll(dir, "<dir>"),
      );
      assert.equal(got.length, want.length, `problems: ${got.join("\n")}`);
      want.forEach((w, i) => {
        assert.ok(sameProblem(w, got[i] ?? ""), `${String(got[i])}\nwant ${w}`);
      });
      const r = run(c.jsonOnly ? ["-json-only", dir] : [dir]);
      assert.equal(r.exitCode, c.exitCode);
      assert.equal(c.stdout, "");
      const lines = r.stderr.replaceAll(dir, "<dir>").split("\n");
      const wantLines = c.stderr.split("\n");
      assert.equal(lines.length, wantLines.length, r.stderr);
      wantLines.forEach((w, i) => {
        assert.ok(
          sameProblem(w, lines[i] ?? ""),
          `${String(lines[i])}\nwant ${w}`,
        );
      });
    });
  }
});

describe("command lines are handled as the Go command handled them", () => {
  for (const u of oracle.usage) {
    test(u.name, () => {
      const cleanDir = join(golden, "clean");
      const args = u.args.map((a) => (a === "<golden clean>" ? cleanDir : a));
      const r = run(args);
      assert.equal(r.exitCode, u.exitCode);
      assert.equal(r.stderr.replaceAll(cleanDir, "<golden clean>"), u.stderr);
      assert.equal(u.stdout, "");
    });
  }
});
