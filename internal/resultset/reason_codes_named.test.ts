import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { reasonCodes } from "./reason_codes.ts";

// A reason code cannot lose its meaning unnoticed: every code on the list of
// reason codes is named in at least one test file. The list is the one list
// (spec 22): a code that a Check assigns and the list lacks fails the type
// check, so this guard reads the list and does not scan the sources.

const root = join(import.meta.dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "testdata") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = ["internal", "cmd"].flatMap((d) => walk(join(root, d)));
const isTest = (f: string): boolean => f.endsWith(".test.ts");
// The tests of the list itself name every code by reading it; they do not
// count.
const ofTheList = new Set([
  import.meta.filename,
  join(import.meta.dirname, "reason_codes.test.ts"),
]);
const tests = files.filter((f) => isTest(f) && !ofTheList.has(f));
const testText = tests.map((f) => readFileSync(f, "utf8")).join("\n");

/** named says whether a test file names the code. */
function named(c: string): boolean {
  // A code with an underscore is a word of its own anywhere in a test. A
  // plain word ("timeout") has to stand in quotes or backticks.
  const re = c.includes("_")
    ? new RegExp(String.raw`\b${c}\b`)
    : new RegExp("[\"'`]" + c + "[\"'`]");
  return re.test(testText);
}

// The codes that a ticket that is not merged yet names in its own tests. The
// guard counts what is on the branch. Whoever merges that ticket deletes the
// code from this list, and the last test below fails until they do. Empty now.
const namedByPendingTickets = new Set<string>();

test("the list holds the codes the guard expects", () => {
  // A list that broke would be short and the guard would pass for nothing.
  assert.ok(reasonCodes.length >= 150, `only ${String(reasonCodes.length)}`);
  for (const c of [
    "tool_failed",
    "findings_cut",
    "includes_over_limit",
    "knip_second_run_failed",
    "prerequisite_failed_project",
  ]) {
    assert.ok(
      (reasonCodes as readonly string[]).includes(c),
      `${c} is missing`,
    );
  }
});

test("every reason code on the list is named in a test file", () => {
  const missing = reasonCodes
    .filter((c) => !named(c) && !namedByPendingTickets.has(c))
    .sort();

  assert.deepEqual(
    missing,
    [],
    "reason codes that no test file names; add a test that reaches each one",
  );
});

test("a code that waits for a ticket is still unnamed", () => {
  const done = [...namedByPendingTickets].filter((c) => named(c));
  assert.deepEqual(
    done,
    [],
    "these codes are named in a test now; delete them from namedByPendingTickets",
  );
});
