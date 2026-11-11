import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { reasonCodes } from "./reason_codes.ts";

// A reason code cannot lose its meaning unnoticed: every reason code that the
// tool's sources can assign is named in at least one test file. The guard
// reads the sources for the places where a code is assigned (the `reason_code`
// of a Limitation, the `reasonCode` of a Result, a constant named reason...,
// the first argument of limitation(...)) and the list of reasonCodes, and
// looks for each code in the text of the test files. Spec 22 turns the codes
// into an enum of the Report schema; the guard then reads the enum.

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
const isTestSupport = (f: string): boolean => f.endsWith(".testutil.ts");
const sources = files.filter(
  (f) =>
    (f.endsWith(".ts") || f.endsWith(".js")) && !isTest(f) && !isTestSupport(f),
);
const tests = files.filter((f) => isTest(f) && f !== import.meta.filename);

const code = "([a-z][a-z0-9]*(?:_[a-z0-9]+)*)";
const assignments = [
  // reason_code: "x", reasonCode: "x", reasonCode = "x"
  new RegExp(String.raw`\breason_?[cC]ode\s*[:=]\s*"${code}"`, "g"),
  // limitation("x", ...)
  new RegExp(String.raw`\blimitation\(\s*"${code}"`, "g"),
  // const reasonFoo = "x", const fooReason = "x"
  new RegExp(
    String.raw`\bconst\s+(?:reason\w*|\w*Reason\w*)\s*=\s*"${code}"`,
    "g",
  ),
];

/** assignableCodes maps every reason code to the source files that assign it. */
function assignableCodes(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const add = (c: string, file: string): void => {
    let s = found.get(c);
    if (s === undefined) {
      s = new Set();
      found.set(c, s);
    }
    s.add(file);
  };
  for (const c of reasonCodes) add(c, "internal/resultset/reason_codes.ts");
  for (const f of sources) {
    const text = readFileSync(f, "utf8");
    for (const re of assignments) {
      for (const m of text.matchAll(re)) {
        add(m[1] ?? "", relative(root, f));
      }
    }
  }
  return found;
}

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

// The codes that tickets 14 and 15 of spec 23 (the install step and the
// second Knip run) name in their own tests. The guard counts what is on the
// branch; whoever merges those tickets deletes the matching line here, and
// the test below fails until they do.
const namedByPendingTickets = new Set([
  "knip_second_run_failed",
  "lockfile_not_produced",
  "npm_missing",
]);

test("the scan finds the reason codes the sources assign", () => {
  const codes = assignableCodes();
  // A scan that broke would find too little and pass the guard for nothing.
  assert.ok(codes.size >= 90, `only ${String(codes.size)} codes found`);
  for (const c of [
    "tool_failed",
    "findings_cut",
    "includes_over_limit",
    "knip_second_run_failed",
    "prerequisite_failed_project",
  ]) {
    assert.ok(codes.has(c), `${c} is not found`);
  }
  assert.deepEqual(
    [...(codes.get("includes_over_limit") ?? [])],
    ["internal/checks/gitlab_ci_includes.ts"],
  );
});

test("every reason code that the tool can assign is named in a test file", () => {
  const missing = [...assignableCodes()]
    .filter(([c]) => !named(c) && !namedByPendingTickets.has(c))
    .map(([c, fs]) => `${c} (${[...fs].join(", ")})`)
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
