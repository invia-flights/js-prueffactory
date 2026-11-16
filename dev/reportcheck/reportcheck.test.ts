import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import { goldenSets } from "../../internal/resultset/helpers.testutil.ts";
import { SchemaVersion } from "../../internal/resultset/types.ts";
import { FileName, report } from "../../internal/schema/schema.ts";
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

// copyGolden copies a golden folder of the writer to dir and adds the schema
// file, which the golden folders leave out because the schema package owns it:
// the folder is what a Run leaves.
function copyGolden(name: string, dir: string): void {
  cpSync(join(golden, name), dir, { recursive: true });
  writeFileSync(join(dir, FileName), report());
}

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

// Spec 24, ticket 02 (schema 0.13.0): producer.vcs_dirty is a boolean.
describe("producer.vcs_dirty", () => {
  test("a Report of a dirty build is accepted", (t) => {
    const dir = writeReport(t);
    replaceInReport(dir, `"vcs_dirty": false`, `"vcs_dirty": true`);
    assert.deepEqual(check(dir), []);
  });

  for (const bad of [`"true"`, `1`, `null`]) {
    test(`${bad} is rejected`, (t) => {
      const dir = writeReport(t);
      replaceInReport(dir, `"vcs_dirty": false`, `"vcs_dirty": ${bad}`);
      assert.notDeepEqual(check(dir), []);
    });
  }

  test("a Report without it is rejected", (t) => {
    const dir = writeReport(t);
    replaceInReport(dir, `,\n    "vcs_dirty": false`, ``);
    assert.notDeepEqual(check(dir), []);
  });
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
    copyGolden("hostile", dir);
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
    copyGolden("benchmark-pass", dir);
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

// Spec 22 (finding M9): reportcheck looks at the whole report folder, not at
// report.json alone. Each damage below is made on a folder that the writer
// wrote from the result set of a golden test, and judged through the main
// function of the tool.
describe("a damaged report folder is not valid", () => {
  // hostile is the golden set with artifacts of three kinds.
  function written(t: TestContext, markdown = true): string {
    const dir = join(tempDir(t), "run");
    const set = goldenSets().hostile;
    assert.ok(set);
    write(dir, set, { json: true, markdown });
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

  test("the written folder is valid", (t) => {
    const r = run([written(t)]);
    assert.deepEqual(r, { exitCode: 0, stderr: "" });
  });

  test("an artifacts folder that was deleted", (t) => {
    const dir = written(t);
    rmSync(join(dir, "artifacts"), { recursive: true });
    const lines = problems(dir);
    assert.equal(lines.length, 4, lines.join("\n"));
    assert.match(
      lines.join("\n"),
      /reportcheck: artifacts\/evidence\/0ecfe12fb21c14c5\.txt is missing from <dir>/,
    );
  });

  test("an artifact that was deleted", (t) => {
    const dir = written(t);
    rmSync(join(dir, "artifacts", "evidence", "0ecfe12fb21c14c5.txt"));
    assert.deepEqual(problems(dir), [
      "reportcheck: artifacts/evidence/0ecfe12fb21c14c5.txt is missing from <dir>",
    ]);
  });

  test("an artifact whose content changed, with the size kept", (t) => {
    const dir = written(t);
    const file = join(dir, "artifacts", "evidence", "0ecfe12fb21c14c5.txt");
    const data = readFileSync(file);
    data[0] = (data[0] ?? 0) ^ 1;
    writeFileSync(file, data);
    assert.deepEqual(problems(dir), [
      `reportcheck: artifacts/evidence/0ecfe12fb21c14c5.txt has the SHA-256 ${createHash("sha256").update(data).digest("hex")}, the Report says 0ecfe12fb21c14c5fb26a97bcba31b7f8006728896040adaea7c858010e7cd24`,
    ]);
  });

  test("an artifact whose size changed", (t) => {
    const dir = written(t);
    const file = join(dir, "artifacts", "evidence", "0ecfe12fb21c14c5.txt");
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("x")]));
    assert.deepEqual(problems(dir), [
      "reportcheck: artifacts/evidence/0ecfe12fb21c14c5.txt has 6001 bytes, the Report says 6000",
    ]);
  });

  test("a file in artifacts that the Report does not list", (t) => {
    const dir = written(t);
    mkdirSync(join(dir, "artifacts", "extra"));
    writeFileSync(join(dir, "artifacts", "extra", "left.txt"), "x");
    writeFileSync(join(dir, "artifacts", "top.txt"), "x");
    assert.deepEqual(problems(dir), [
      "reportcheck: artifacts/extra/left.txt is in <dir> but the Report does not list it",
      "reportcheck: artifacts/top.txt is in <dir> but the Report does not list it",
    ]);
  });

  test("report.schema.json that was deleted", (t) => {
    const dir = written(t);
    rmSync(join(dir, FileName));
    assert.deepEqual(problems(dir), [
      "reportcheck: report.schema.json is missing from <dir>",
    ]);
  });

  test("report.schema.json that was changed", (t) => {
    const dir = written(t);
    writeFileSync(
      join(dir, FileName),
      readFileSync(join(dir, FileName), "utf8").replace(
        `"title": "js-prueffactory report"`,
        `"title": "another report"`,
      ),
    );
    assert.deepEqual(problems(dir), [
      `reportcheck: report.schema.json differs from the schema of this build, which has the same version ${SchemaVersion}`,
    ]);
  });

  test("report.schema.json of another version than report.json declares is a problem", (t) => {
    const dir = written(t);
    writeFileSync(
      join(dir, FileName),
      readFileSync(join(dir, FileName), "utf8").replace(
        `"schema_version": { "const": "${SchemaVersion}" }`,
        `"schema_version": { "const": "0.11.0" }`,
      ),
    );
    assert.deepEqual(problems(dir), [
      `reportcheck: report.schema.json is the schema of version 0.11.0, but report.json declares schema_version ${SchemaVersion}`,
    ]);
  });

  test("report.schema.json that pins no version is only read", (t) => {
    const dir = written(t);
    writeFileSync(join(dir, FileName), "{}");
    assert.deepEqual(run([dir]), { exitCode: 0, stderr: "" });
  });

  test("report.schema.json that is not JSON", (t) => {
    const dir = written(t);
    writeFileSync(join(dir, FileName), "not json");
    assert.deepEqual(problems(dir), [
      "reportcheck: report.schema.json is not valid JSON",
    ]);
  });

  test("a result line that only quoted project text imitates does not count", (t) => {
    const dir = written(t);
    const file = join(dir, "report.md");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "**Result:** exit code 1 (",
        "| **Result:** exit code 1 (",
      ),
    );
    assert.match(
      problems(dir).join("\n"),
      /report\.md does not say exit code 1/,
    );
  });

  test("report.md that was emptied", (t) => {
    const dir = written(t);
    writeFileSync(join(dir, "report.md"), "");
    assert.deepEqual(problems(dir), ["reportcheck: report.md is empty"]);
  });

  test("report.md of another Run", (t) => {
    const dir = written(t);
    const file = join(dir, "report.md");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replaceAll(
        "20261025T101500Z-demo-aaaa",
        "20261025T101500Z-other-bbbb",
      ),
    );
    const lines = problems(dir);
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(
      lines[0] ?? "",
      /^reportcheck: report\.md does not name the run ID .* of report\.json$/,
    );
  });

  test("report.md with another exit code", (t) => {
    const dir = written(t);
    const file = join(dir, "report.md");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "**Result:** exit code 1",
        "**Result:** exit code 2",
      ),
    );
    assert.match(
      problems(dir).join("\n"),
      /^reportcheck: report\.md does not say exit code 1, the exit code of report\.json$/,
    );
  });

  test("report.invalid.json in the folder", (t) => {
    const dir = written(t);
    writeFileSync(join(dir, "report.invalid.json"), "{}");
    assert.deepEqual(problems(dir), [
      "reportcheck: report.invalid.json is in <dir>: a Run kept a Report that failed its own validation there",
    ]);
  });

  test("two damages are both reported", (t) => {
    const dir = written(t);
    rmSync(join(dir, FileName));
    writeFileSync(join(dir, "report.md"), "");
    assert.deepEqual(problems(dir), [
      "reportcheck: report.schema.json is missing from <dir>",
      "reportcheck: report.md is empty",
    ]);
  });

  test("an artifact path that leaves the folder is a problem and is not read", (t) => {
    const dir = written(t);
    const outside = join(tempDir(t), "outside.txt");
    writeFileSync(outside, "secret");
    const file = join(dir, "report.json");
    const text = readFileSync(file, "utf8").replace(
      "artifacts/evidence/0ecfe12fb21c14c5.txt",
      `artifacts/../../${outside.slice(1)}`,
    );
    writeFileSync(file, text);
    const lines = problems(dir);
    assert.match(
      lines.join("\n"),
      /artifacts\/\.\.\/\.\.\/.*outside\.txt leaves the report folder/,
    );
    assert.doesNotMatch(lines.join("\n"), /SHA-256|bytes/);
  });

  test("an artifact that is a link is a problem and its target is not read", (t) => {
    const dir = written(t);
    const name = join(dir, "artifacts", "evidence", "0ecfe12fb21c14c5.txt");
    const target = join(tempDir(t), "target.txt");
    writeFileSync(target, readFileSync(name));
    rmSync(name);
    symlinkSync(target, name);
    assert.deepEqual(problems(dir), [
      "reportcheck: artifacts/evidence/0ecfe12fb21c14c5.txt is a link, not a file",
    ]);
  });

  test("a link in the folder of an artifact is a problem too", (t) => {
    const dir = written(t);
    const real = join(dir, "artifacts", "tests");
    const moved = join(tempDir(t), "moved");
    cpSync(real, moved, { recursive: true });
    rmSync(real, { recursive: true });
    symlinkSync(moved, real);
    const lines = problems(dir);
    assert.match(
      lines.join("\n"),
      /artifacts\/tests\/syntax.*is behind a link/,
    );
  });

  test("a Run with --format json passes with -json-only", (t) => {
    const dir = written(t, false);
    assert.equal(existsSync(join(dir, "report.md")), false);
    assert.deepEqual(run(["-json-only", dir]), { exitCode: 0, stderr: "" });
    assert.match(problems(dir).join("\n"), /report\.md is missing/);
  });

  test("a report.md in the folder of a Run with --format json is a problem", (t) => {
    const dir = written(t, false);
    writeFileSync(join(dir, "report.md"), "# left over\n");
    assert.deepEqual(problems(dir, "-json-only"), [
      `reportcheck: report.md is in <dir>, but a folder of a Run with --format json holds none`,
    ]);
  });

  test("a folder with both formats passes without a flag", (t) => {
    const dir = written(t);
    assert.ok(artifactFiles(dir).length > 0);
    assert.deepEqual(run([dir]), { exitCode: 0, stderr: "" });
  });

  test("the marker of a Run is not an unlisted file", (t) => {
    const dir = written(t);
    writeFileSync(join(dir, ".js-prueffactory-run"), "{}");
    assert.deepEqual(run([dir]), { exitCode: 0, stderr: "" });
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
interface Run {
  id: string;
  exit_code: number;
}

function folder(t: TestContext, c: FolderCase): string {
  const dir = join(tempDir(t), "run");
  const base = oracle.bases[c.base];
  // The Go build wrote the schema 0.4.0: its base Report is read as the
  // the current schema holds it, and the byte offsets of the cases move with it.
  let upgraded: UpgradedText;
  if (base === undefined) {
    copyGolden(c.base, dir);
    // The offsets of the cases were recorded in the golden Reports of the Go
    // build: the field parallel_checks, which they did not have, moves them.
    const text = readFileSync(join(dir, "report.json"), "utf8");
    upgraded = { text, shift: shiftOfCurrentGolden(text) };
  } else {
    upgraded = upgradeGoText(base);
    mkdirSync(dir);
    writeFileSync(join(dir, "report.json"), upgraded.text);
    // The Go build wrote only the two Report files. Here the folder is what a
    // Run leaves: the schema file and a report.md of the same Run as well.
    const ids = (JSON.parse(upgraded.text) as { run: Run }).run;
    writeFileSync(join(dir, FileName), report());
    writeFileSync(
      join(dir, "report.md"),
      `# Report\n\n- Run ID: \`${ids.id}\`\n\n**Result:** exit code ${String(ids.exit_code)} (x).\n`,
    );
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

// Spec 22 (finding M9): reportcheck also looks at the artifacts and at report.md.
// A few oracle entries recorded an answer without the problem that these
// checks add. The entries stay as the Go build recorded them; the test states
// the added problem, which follows the recorded ones, itself.
const populatedAdded = [
  'execution E-0001 is selected but Check "tests.existing" is not in selection.effective_checks',
  "artifacts/a.json is missing from <dir>",
];
const addedByTheFolderChecks: Record<string, string[]> = {
  "an exit code that does not fit the Report": [
    "report.md does not say exit code 1, the exit code of report.json",
  ],
  "a repeated key, last one breaks": [
    "report.md does not say exit code 1, the exit code of report.json",
  ],
  // The populated Report lists an artifact whose file the oracle never held.
  // Its execution of tests.existing is selected, and the recorded Selection
  // names only syntax.parse: a state spec 22, ticket 03 forbids.
  "populated contexts.limits.cpus = 1.0": populatedAdded,
  "populated summary.scope_completeness.ratio = 1.0": populatedAdded,
  "populated summary.standard_completeness.ratio = 1.0": populatedAdded,
  "populated metrics.value = 1.0": populatedAdded,
};

// Spec 22 (review of finding M9): a folder checked with -json-only holds no
// report.md. The Go command did not look; the recorded -json-only entries whose
// folder still has a report.md stay as recorded, and the test states the
// problem that follows the recorded ones.
function jsonOnlyWithMarkdown(jsonOnly: boolean, dir: string): string[] {
  return jsonOnly && existsSync(join(dir, "report.md"))
    ? [
        "report.md is in <dir>, but a folder of a Run with --format json holds none",
      ]
    : [];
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
      const added = [
        ...(addedByTheFolderChecks[c.name] ?? []),
        ...jsonOnlyWithMarkdown(c.jsonOnly, dir),
      ];
      const want = [...(c.problems ?? []), ...added];
      const got = checkFiles(dir, !c.jsonOnly).map((p) =>
        p.replaceAll(dir, "<dir>"),
      );
      assert.equal(got.length, want.length, `problems: ${got.join("\n")}`);
      want.forEach((w, i) => {
        assert.ok(sameProblem(w, got[i] ?? ""), `${String(got[i])}\nwant ${w}`);
      });
      const r = run(c.jsonOnly ? ["-json-only", dir] : [dir]);
      assert.equal(r.exitCode, added.length > 0 ? 1 : c.exitCode);
      assert.equal(c.stdout, "");
      const lines = r.stderr.replaceAll(dir, "<dir>").split("\n");
      const wantLines = (
        c.stderr + added.map((a) => `reportcheck: ${a}\n`).join("")
      ).split("\n");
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

// Spec 22 (finding M9) added -markdown-only: the recorded usage line names
// only -json-only, so the test states the new line itself and keeps
// comparing the rest of each entry as recorded.
const goUsage = "usage: reportcheck [-json-only] <report-folder>\n";
const usageNow =
  "usage: reportcheck [-json-only | -markdown-only] <report-folder>\n";

describe("command lines are handled as the Go command handled them", () => {
  for (const u of oracle.usage) {
    test(u.name, (t) => {
      // The folder of the golden clean Report with the schema file a Run leaves.
      const cleanDir = join(tempDir(t), "clean");
      copyGolden("clean", cleanDir);
      const args = u.args.map((a) => (a === "<golden clean>" ? cleanDir : a));
      const r = run(args);
      // Spec 22: -json-only on the folder of the golden clean Report, which
      // holds a report.md, is a problem now (see jsonOnlyWithMarkdown).
      const mdProblem =
        u.exitCode === 0 && u.args.includes("--json-only")
          ? "reportcheck: report.md is in <golden clean>, but a folder of a Run with --format json holds none\n"
          : "";
      // The folder does not exist: the Go build named the two Report files; the
      // schema file is the third that is missing (spec 22, finding M9).
      const gone = u.args.includes("/nonexistent/reportcheck-oracle")
        ? "reportcheck: report.schema.json is missing from /nonexistent/reportcheck-oracle\n"
        : "";
      assert.equal(r.exitCode, mdProblem === "" ? u.exitCode : 1);
      assert.equal(
        r.stderr.replaceAll(cleanDir, "<golden clean>"),
        u.stderr.replaceAll(goUsage, usageNow) + gone + mdProblem,
      );
      assert.equal(u.stdout, "");
    });
  }
});
