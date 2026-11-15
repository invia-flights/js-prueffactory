import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, type TestContext, test } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";
import { errorMessage } from "../gocompat/errors.ts";
import { checkValid } from "../gocompat/unmarshal.ts";
import { sortStrings } from "../gocompat/strings.ts";
import { ExitInternalError } from "../resultset/exitcode.ts";
import { finalize } from "../resultset/finalize.ts";
import { normalizePointers } from "../resultset/helpers.testutil.ts";
import { newFingerprint } from "../resultset/fingerprint.ts";
import { minimal, SHA } from "../resultset/resultsettest/sample.testutil.ts";
import {
  ConfidenceConfirmed,
  KindDefect,
  type Set,
  SeverityNote,
  TrustUntrusted,
} from "../resultset/types.ts";
import {
  newEvidence,
  newFinding,
  newLocation,
  newMetric,
} from "../resultset/zero.ts";
import { report, validate } from "../schema/schema.ts";
import { InvalidReportError, JSONFile, MarkdownFile, write } from "./writer.ts";

function names(dir: string): string[] {
  return sortStrings(readdirSync(dir));
}

function invalidError(fn: () => void): InvalidReportError {
  try {
    fn();
  } catch (err) {
    if (err instanceof InvalidReportError) {
      return err;
    }
    throw err;
  }
  assert.fail("no InvalidReportError");
}

// Go: TestWritesBothReportsAndTheSchemaAtomically.
test("writes both reports and the schema, and no temporary files remain", (t) => {
  const dir = join(tempDir(t), "run");
  write(dir, minimal(), { json: true, markdown: true });
  assert.deepEqual(names(dir), [
    "report.json",
    "report.md",
    "report.schema.json",
  ]);
  assert.deepEqual(validate(readFileSync(join(dir, "report.json"))), []);
  assert.ok(
    readFileSync(join(dir, "report.schema.json")).equals(Buffer.from(report())),
    "report.schema.json differs from the shipped schema",
  );
  for (const name of names(dir)) {
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o644, name);
  }
});

// Go: TestFormatSelection. --format json, markdown and both.
describe("format selection", () => {
  const cases: [string, { json: boolean; markdown: boolean }, string[]][] = [
    [
      "json only",
      { json: true, markdown: false },
      ["report.json", "report.schema.json"],
    ],
    ["markdown only", { json: false, markdown: true }, ["report.md"]],
    [
      "both",
      { json: true, markdown: true },
      ["report.json", "report.md", "report.schema.json"],
    ],
  ];
  for (const [name, formats, want] of cases) {
    test(name, (t) => {
      const dir = join(tempDir(t), "run");
      write(dir, minimal(), formats);
      assert.deepEqual(names(dir), want);
    });
  }
});

// Go: TestInconsistentSetIsKeptAsInvalidAndNothingElseIsWritten.
test("an inconsistent set is kept as report.invalid.json and nothing else is written", (t) => {
  const s = minimal();
  s.summary.gates = 5; // contradicts the empty list of Findings
  const dir = join(tempDir(t), "run");
  const err = invalidError(() => {
    write(dir, s, { json: true, markdown: true });
  });
  assert.ok(err.problems.length > 0);
  assert.equal(err.path, join(dir, "report.invalid.json"));
  assert.deepEqual(names(dir), ["report.invalid.json"]);
  assert.equal(
    checkValid(readFileSync(join(dir, "report.invalid.json"))),
    undefined,
    "report.invalid.json is not JSON",
  );
});

// The message of the error is what the CLI writes to stderr after
// "js-prueffactory: " before it exits with ExitInternalError (3). It matches
// the Go writer's message, recorded in testdata/go-oracle.json.
describe("an invalid Report reads as in the Go build", () => {
  const oracle = JSON.parse(
    readFileSync(new URL("testdata/go-oracle.json", import.meta.url), "utf8"),
  ) as { invalid: { name: string; message: string }[] };
  const mutations: Record<string, (s: Set) => void> = {
    "gates contradict the Findings": (s) => {
      s.summary.gates = 5;
    },
    "made-up budget source": (s) => {
      s.run.budget_source = "made-up";
    },
    both: (s) => {
      s.summary.gates = 5;
      s.run.budget_source = "made-up";
      const e = s.checks[0];
      assert.ok(e);
      e.status = "weird" as typeof e.status;
    },
  };
  for (const c of oracle.invalid) {
    test(c.name, (t) => {
      const s = minimal();
      mutations[c.name]?.(s);
      const dir = join(tempDir(t), "run");
      const err = invalidError(() => {
        write(dir, s, { json: true, markdown: true });
      });
      assert.equal(
        normalizePointers([err.message.replaceAll(dir, "<DIR>")])[0],
        c.message,
      );
      assert.equal(ExitInternalError, 3);
      assert.deepEqual(names(dir), ["report.invalid.json"]);
    });
  }
});

test("a Report with a negative duration is refused, for the Run and for an execution", (t) => {
  // Spec 16 (clean end on every path): the engine measures durations on a
  // monotonic clock; the schema's minimum of 0 stays the safety net.
  const run = minimal();
  run.run.duration_ms = -2000;
  const dir = join(tempDir(t), "run");
  const err = invalidError(() => {
    write(dir, run, { json: true, markdown: true });
  });
  assert.match(err.message, /\/run\/duration_ms: minimum: got -2,000, want 0/);

  const exec = minimal();
  const first = exec.checks[0];
  assert.ok(first !== undefined);
  first.duration_ms = -1;
  const dir2 = join(tempDir(t), "exec");
  const err2 = invalidError(() => {
    write(dir2, exec, { json: true, markdown: true });
  });
  assert.match(err2.message, /duration_ms: minimum: got -1, want 0/);
});

// Spec 20, ticket 10: a NaN cannot be encoded as JSON. The rules run first and
// name the field, so the Report fails its own validation (exit code 3) and the
// encoder's message does not replace it.
test("a NaN Metric is refused by the validator, which names the field, before the writer encodes", (t) => {
  const s = minimal();
  const first = s.contexts[0];
  assert.ok(first !== undefined);
  s.metrics.push(
    newMetric({
      id: "M-0001",
      check_id: "types.strictness",
      context_id: first.id,
      name: "strict_gap_errors",
      unit: "errors",
      value: Number.NaN,
    }),
  );
  const dir = join(tempDir(t), "run");
  const err = invalidError(() => {
    write(dir, s, { json: true, markdown: true });
  });
  assert.equal(
    err.problems[0],
    "/metrics/0/value: metric strict_gap_errors of types.strictness is NaN, not a finite number",
  );
  assert.doesNotMatch(err.message, /cannot render/);
  assert.match(err.message, /^the Report failed its own validation:\n/);
  assert.equal(ExitInternalError, 3);
  assert.equal(existsSync(dir), false, "no folder is left behind");
});

// Go: TestTheMessageOfAnInvalidReportIsShortAndCarriesNotes.
test("the message of an invalid Report is short and carries notes", () => {
  const problems = Array.from(
    { length: 100 },
    (_, i) => `/findings/${String(i)}/title: wrong`,
  );
  const err = new InvalidReportError(problems, "/out/report.invalid.json");
  err.addNotes("note about the rule");
  const msg = err.message;
  for (const want of [
    "report.invalid.json",
    "/findings/0/title",
    "and 80 more problems",
    "note about the rule",
  ]) {
    assert.ok(msg.includes(want), `message lacks ${want}:\n${msg}`);
  }
  assert.ok(!msg.includes("/findings/50/title"), "lists all 100 problems");
  assert.equal(err.problems.length, 100, "the error lost problems");
  assert.equal(
    msg.split("\n").slice(0, 3).join("\n"),
    "the Report failed its own validation (kept as /out/report.invalid.json):\n  /findings/0/title: wrong\n  /findings/1/title: wrong",
  );
  assert.ok(
    msg.endsWith(
      "  /findings/19/title: wrong\n  ... and 80 more problems\nnote about the rule",
    ),
  );
});

// Go: TestSchemaViolationIsRefusedToo.
test("a schema violation is refused too, with the problems listed", (t) => {
  const s = minimal();
  s.run.budget_source = "made-up";
  const dir = join(tempDir(t), "run");
  const err = invalidError(() => {
    write(dir, s, { json: true, markdown: false });
  });
  assert.deepEqual(err.problems, [
    "/run/budget_source: value must be one of 'default', 'fast_default', 'flag', 'ci_job_timeout'",
  ]);
});

function withLongEvidence(): Set {
  const s = minimal();
  s.findings = [
    newFinding({
      id: "k",
      check_id: "syntax.parse",
      execution_id: "E-0001",
      context_id: "C-0002",
      rule_id: "SyntaxError",
      fingerprint: newFingerprint("syntax.parse", "SyntaxError", "a.js", "m"),
      kind: KindDefect,
      severity: SeverityNote,
      confidence: ConfidenceConfirmed,
      title: "t",
      message: "m",
      locations: [
        newLocation({
          role: "primary",
          path_base: "project_root",
          path: "a.js",
          file_sha256: SHA,
        }),
      ],
      evidence: [
        newEvidence({
          kind: "tool_output",
          text: "long ".repeat(2000),
          origin: "node",
          trust: TrustUntrusted,
        }),
      ],
      reproduction: {
        rerun_command: ["js-prueffactory"],
        test: null,
        verified_by: ["syntax.parse"],
      },
    }),
  ];
  finalize(s);
  return s;
}

// Spec 15 (finding M1): a Finding in a symbolic link, in a file that an install
// script or a test created in the Working copy, or in a file that vanished has
// no Snapshot content to hash. Its location says so with null.
test("a location without Snapshot content has a null hash and the Report is valid", (t) => {
  const s = withLongEvidence();
  const f = s.findings[0];
  const loc = f?.locations[0];
  assert.ok(f && loc);
  // A Gate, so that report.md describes the Finding in detail.
  f.gate = true;
  loc.path = "main-link.js";
  loc.file_sha256 = null;
  finalize(s);
  const dir = join(tempDir(t), "run");
  write(dir, s, { json: true, markdown: true });
  assert.ok(!existsSync(join(dir, "report.invalid.json")));
  const json = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as {
    findings: { locations: { path: string; file_sha256: string | null }[] }[];
  };
  assert.deepEqual(
    json.findings[0]?.locations.map((l) => [l.path, l.file_sha256]),
    [["main-link.js", null]],
  );
  const md = readFileSync(join(dir, "report.md"), "utf8");
  const line = md.split("\n").find((l) => l.startsWith("- Location"));
  assert.ok(line !== undefined);
  assert.ok(line.includes("main-link.js"), "the location is shown");
  assert.ok(!line.includes("SHA-256"), `no hash in: ${line}`);
});

test("an empty file_sha256 is refused", (t) => {
  const s = withLongEvidence();
  const loc = s.findings[0]?.locations[0];
  assert.ok(loc);
  loc.file_sha256 = "";
  const dir = join(tempDir(t), "run");
  const err = invalidError(() => {
    write(dir, s, { json: true, markdown: true });
  });
  assert.ok(
    err.problems.some((p) => p.includes("file_sha256")),
    err.problems.join("\n"),
  );
  assert.deepEqual(names(dir), ["report.invalid.json"]);
});

// Go: TestWriterSavesArtifactsNextToTheReportsAndLinksThemFromMarkdown.
test("artifacts are saved next to the reports and linked from report.md", (t) => {
  const s = withLongEvidence();
  const dir = join(tempDir(t), "run");
  write(dir, s, { json: true, markdown: true });
  const a = s.artifacts[0];
  assert.ok(a);
  assert.equal(
    readFileSync(join(dir, ...a.path.split("/")), "utf8"),
    "long ".repeat(2000),
  );
  const md = readFileSync(join(dir, "report.md"), "utf8");
  assert.ok(
    md.includes("](" + a.path + ")"),
    `report.md does not link ${a.path}`,
  );
  const left = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
    (p) => p.includes(".tmp-"),
  );
  assert.deepEqual(left, [], "temporary files left behind");
});

// Go: TestWriterWritesNoArtifactsForAnInvalidSet.
test("no artifacts are written for an invalid set", (t) => {
  const s = withLongEvidence();
  s.summary.gates = 3;
  const dir = join(tempDir(t), "run");
  invalidError(() => {
    write(dir, s, { json: true, markdown: true });
  });
  assert.deepEqual(names(dir), ["report.invalid.json"]);
});

// Go: TestWriterRefusesAnArtifactPathOutsideTheReportFolder.
test("an artifact path outside the report folder is refused", (t) => {
  const s = withLongEvidence();
  const a = s.artifacts[0];
  assert.ok(a);
  a.path = "../escaped.txt";
  const parent = tempDir(t);
  invalidError(() => {
    write(join(parent, "run"), s, { json: true, markdown: false });
  });
  assert.ok(!existsSync(join(parent, "escaped.txt")));
});

test("an artifact the producer saved itself is not written again", (t) => {
  const s = withLongEvidence();
  const a = s.artifacts[0];
  assert.ok(a);
  a.content = null;
  const dir = join(tempDir(t), "run");
  write(dir, s, { json: true, markdown: false });
  assert.ok(!existsSync(join(dir, ...a.path.split("/"))));
});

test("a report folder that cannot be created is reported in Go's words", (t) => {
  const parent = tempDir(t);
  writeFileSync(join(parent, "file"), "x");
  const dir = join(parent, "file", "run");
  assert.throws(
    () => {
      write(dir, minimal(), { json: true, markdown: true });
    },
    {
      message: `cannot create the report folder: mkdir ${join(parent, "file")}: not a directory`,
    },
  );
});

test("a file that cannot be written names the file", (t) => {
  const dir = join(tempDir(t), "run");
  write(dir, minimal(), { json: true, markdown: false });
  chmodSync(dir, 0o555);
  try {
    assert.throws(
      () => {
        write(dir, minimal(), { json: true, markdown: false });
      },
      {
        // Go's os.CreateTemp names the file it tried.
        message:
          /^cannot write report\.schema\.json: open .*\/\.report\.schema\.json\.tmp-[0-9]+: permission denied$/,
      },
    );
  } finally {
    // So that the test kit can remove the folder.
    chmodSync(dir, 0o755);
  }
});

test("a temporary file that cannot be created leaves nothing in the folder", (t) => {
  const dir = join(tempDir(t), "run");
  mkdirSync(dir);
  chmodSync(dir, 0o555);
  try {
    assert.throws(
      () => {
        write(dir, minimal(), { json: true, markdown: true });
      },
      {
        message:
          /^cannot write report\.schema\.json: open .*\/\.report\.schema\.json\.tmp-[0-9]+: permission denied$/,
      },
    );
    assert.deepEqual(names(dir), []);
  } finally {
    // So that the test kit can remove the folder.
    chmodSync(dir, 0o755);
  }
});

test("a finished file that cannot be moved into place is reported and its temporary file is removed", (t) => {
  const dir = join(tempDir(t), "run");
  // A folder where report.json belongs: rename cannot replace it.
  mkdirSync(join(dir, JSONFile), { recursive: true });
  assert.throws(
    () => {
      write(dir, minimal(), { json: true, markdown: true });
    },
    {
      message:
        /^cannot write report\.json: rename .*\/\.report\.json\.tmp-[0-9]+ .*\/report\.json: is a directory\n/,
    },
  );
  assert.ok(statSync(join(dir, JSONFile)).isDirectory());
  assert.deepEqual(readdirSync(join(dir, JSONFile)), []);
  assert.deepEqual(
    names(dir).filter((n) => n.includes(".tmp-")),
    [],
  );
});

// A Report is whole or absent: report.json (or report.md without JSON) is the
// last file, and a failure at any file removes every file the call created.
describe("a Report is whole or absent", () => {
  // blocked runs write into a folder where a folder stands in the way of one
  // report file, so that the write of that file fails. The folder of the
  // test stays; everything the writer made must go.
  function blockedAt(
    t: TestContext,
    file: string,
    formats: { json: boolean; markdown: boolean },
    s: Set = withLongEvidence(),
  ) {
    const dir = join(tempDir(t), "run");
    mkdirSync(join(dir, file), { recursive: true });
    let message = "";
    try {
      write(dir, s, formats);
    } catch (err) {
      message = errorMessage(err);
    }
    assert.notEqual(message, "", "the write did not fail");
    return { dir, message };
  }

  test("a failure at report.md leaves none of the files the writer created", (t) => {
    const s = withLongEvidence();
    const a = s.artifacts[0];
    assert.ok(a);
    const { dir, message } = blockedAt(
      t,
      MarkdownFile,
      { json: true, markdown: true },
      s,
    );
    assert.deepEqual(names(dir), [MarkdownFile], "only the test's own folder");
    assert.match(
      message,
      /^cannot write report\.md: rename .*: is a directory\n/,
    );
    assert.ok(
      message.includes(`removed:\n  ${a.path}\n  report.schema.json`),
      message,
    );
    assert.ok(!message.includes(JSONFile + "\n"), message);
    assert.equal(
      readdirSync(dir, { recursive: true, encoding: "utf8" }).some(
        (p) => p === JSONFile || p.startsWith("artifacts"),
      ),
      false,
      "a file of the Report is left",
    );
  });

  test("with both formats report.json is the last file: a failure there lists report.md among the removed files", (t) => {
    const { dir, message } = blockedAt(t, JSONFile, {
      json: true,
      markdown: true,
    });
    assert.deepEqual(names(dir), [JSONFile]);
    assert.match(message, /\n {2}report\.schema\.json\n {2}report\.md\n/);
  });

  test("with --format markdown report.md is the last file and nothing else but the artifacts is written before it", (t) => {
    const { dir, message } = blockedAt(t, MarkdownFile, {
      json: false,
      markdown: true,
    });
    assert.deepEqual(names(dir), [MarkdownFile]);
    assert.ok(!message.includes("report.schema.json"), message);
    assert.match(message, /removed:\n {2}artifacts\/evidence\/[^\n]*\.txt\n/);
  });

  test("a failure at an artifact removes the artifacts written before it and the folder the call created", (t) => {
    const s = withLongEvidence();
    const first = s.artifacts[0];
    assert.ok(first);
    // A second artifact under the path of the first one's file: its folder
    // cannot be created.
    const dir = join(tempDir(t), "run");
    const content = Buffer.from("x");
    first.path = "artifacts/evidence";
    s.artifacts.push({
      ...first,
      id: "A-0002",
      path: "artifacts/evidence/x.txt",
      content,
      sha256: createHash("sha256").update(content).digest("hex"),
      size: content.length,
    });
    const err = captured(() => {
      write(dir, s, { json: true, markdown: true });
    });
    assert.match(
      err,
      /^cannot create the folder for artifact artifacts\/evidence\/x\.txt: /,
    );
    assert.ok(err.includes("removed:\n  artifacts/evidence\n"), err);
    assert.equal(existsSync(dir), false, "the report folder is left");
    assert.equal(existsSync(dirname(dir)), true, "the parent was there");
  });

  test("a file that was there before the call is not listed as removed", (t) => {
    const dir = join(tempDir(t), "run");
    mkdirSync(join(dir, MarkdownFile), { recursive: true });
    writeFileSync(join(dir, "mine.txt"), "x");
    const err = captured(() => {
      write(dir, minimal(), { json: true, markdown: true });
    });
    assert.deepEqual(names(dir), ["mine.txt", MarkdownFile]);
    assert.ok(!err.includes("mine.txt"), err);
  });

  test("a failure with nothing written yet names no removed files", (t) => {
    const dir = join(tempDir(t), "run");
    mkdirSync(dir);
    chmodSync(dir, 0o555);
    try {
      const err = captured(() => {
        write(dir, minimal(), { json: true, markdown: true });
      });
      assert.ok(!err.includes("\n"), err);
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

function captured(fn: () => void): string {
  try {
    fn();
  } catch (err) {
    return errorMessage(err);
  }
  return assert.fail("the call did not fail");
}

// Spec 22, finding M11: a reason code that is not on the list of reason codes
// makes the Report invalid, for the schema and for the rules, and the problem
// names the code.
test("a Report with an unknown reason code is kept as report.invalid.json and the problems name the code", (t) => {
  const s = minimal();
  s.limitations.push({
    reason_code: "made_up_code" as never,
    message: "m",
    check_id: null,
    path: null,
  });
  const dir = join(tempDir(t), "run");
  const err = invalidError(() => {
    write(dir, s, { json: true, markdown: true });
  });
  assert.deepEqual(names(dir), ["report.invalid.json"]);
  assert.ok(
    err.problems.some((p) => p.startsWith("/limitations/0/reason_code: ")),
    err.problems.join("\n"),
  );
  assert.ok(
    err.problems.some((p) => p.includes('"made_up_code"')),
    err.problems.join("\n"),
  );
});
