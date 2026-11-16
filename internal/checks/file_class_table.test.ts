// The table of File classes (spec 19, ticket 23; spec 25, ticket 03, finding
// P19): one value says which File classes each Check leaves out, and the
// Checks read it. The README's copy of the table is compared with it by the
// contract test (internal/contract/readme_contract.test.ts).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { FileClasses } from "../resultset/types.ts";
import { catalog } from "./catalog.ts";
import { examinesFileClass, skippedFileClasses } from "./file_class_table.ts";

test("every Check of the Catalog has a row", () => {
  assert.deepEqual(
    Object.keys(skippedFileClasses).toSorted(),
    catalog()
      .map((e) => e.id)
      .toSorted(),
  );
});

test("a row lists known File classes, each once", () => {
  for (const [id, row] of Object.entries(skippedFileClasses)) {
    assert.ok(
      row.every((c) => FileClasses.includes(c)),
      id,
    );
    assert.equal(new Set(row).size, row.length, id);
  }
});

test("only security.secrets and quality.size examine Build output", () => {
  const examined = Object.keys(skippedFileClasses)
    .filter((id) =>
      examinesFileClass(id as keyof typeof skippedFileClasses, "build_output"),
    )
    .toSorted();
  assert.deepEqual(examined, ["quality.size", "security.secrets"]);
});

test("only these Checks examine Test data", () => {
  // They report what they find there as a note or mark it in_test_data.
  const examined = Object.keys(skippedFileClasses)
    .filter((id) =>
      examinesFileClass(id as keyof typeof skippedFileClasses, "test_data"),
    )
    .toSorted();
  assert.deepEqual(examined, [
    "artifacts.structured",
    "quality.size",
    "schema.compile",
    "security.secrets",
    "syntax.parse",
  ]);
});

test("the Checks of Source code leave out Test code and the ones of the tests leave out Source code", () => {
  const classes = (id: keyof typeof skippedFileClasses) =>
    FileClasses.filter((c) => examinesFileClass(id, c));
  assert.deepEqual(classes("quality.metrics"), ["source"]);
  assert.deepEqual(classes("security.patterns"), ["source"]);
  assert.deepEqual(classes("types.javascript"), ["source"]);
  assert.deepEqual(classes("tests.smells"), ["test_code"]);
  assert.deepEqual(classes("quality.clones"), ["source", "test_code"]);
  assert.deepEqual(classes("lint.correctness"), ["source", "test_code"]);
  assert.deepEqual(classes("modules.cycles"), [
    "source",
    "test_code",
    "documentation",
  ]);
});

// No Check decides on its own which classes it skips: the class Build output
// is named in the table and in the code that reports the classes in order
// (quality.size), nowhere else among the Checks.
const mayNameBuildOutput = new Set(["file_class_table.ts", "quality_size.ts"]);

/** namesBuildOutput says whether a source text uses the constant of the class Build output. */
function namesBuildOutput(text: string): boolean {
  return /\bBuildOutput\b/.test(text);
}

test("no Check names the class Build output to leave it out", () => {
  const dir = import.meta.dirname;
  const offenders = readdirSync(dir)
    .filter(
      (f) =>
        f.endsWith(".ts") &&
        !f.endsWith(".test.ts") &&
        !f.endsWith(".testutil.ts") &&
        !mayNameBuildOutput.has(f),
    )
    .filter((f) => namesBuildOutput(readFileSync(join(dir, f), "utf8")));
  assert.deepEqual(offenders, []);
});

test("the scan sees a Check that compares a file with the class Build output", () => {
  assert.ok(
    namesBuildOutput(
      'import { BuildOutput } from "../discovery/discovery.ts";\nif (f.class === BuildOutput) continue;',
    ),
  );
  assert.ok(!namesBuildOutput("// Build output is skipped\nconst x = 1;"));
});
