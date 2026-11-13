// What `node --test --test-name-pattern` selects, recorded at the helper seam
// (spec 17, ticket 11, finding T8). The fast test runs it with the Node that
// runs the tests; the Docker test runs the same probe on the oldest Node
// major a project may run. The tool writes a name pattern only in a form
// that this probe has shown to run the test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";

/** Cleanup is what tempDir takes: the context of a test. */
type Where = Parameters<typeof tempDir>[0];

/**
 * RunNode runs `node` with the arguments in a folder that holds the files of
 * the probe, and returns its exit code and what it printed.
 */
export type RunNode = (
  dir: string,
  args: string[],
) => { status: number | null; stdout: string; stderr: string };

/** runHostNode runs the Node that runs this test. */
export const runHostNode: RunNode = (dir, args) => {
  const r = spawnSync(process.execPath, args, {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

function fixture(subtestBody: string): string {
  return `
const { test, describe, it } = require("node:test");
const ran = (name) => console.log("RAN " + name);

test("top level", async (t) => {
  ran("top level");
  await t.test("sub test", () => { ran("sub test"); ${subtestBody} });
  await t.test("nested", async (t) => {
    ran("nested");
    await t.test("deep", () => ran("deep"));
  });
});
test("dup", () => ran("dup 1"));
test("dup", () => ran("dup 2"));
describe("suite", () => {
  it("case", () => ran("case"));
});
`;
}

/** probeFiles is the project of the probe: all its tests pass. */
export const probeFiles = {
  "package.json": `{ "name": "probe", "private": true }\n`,
  "a.test.js": fixture(""),
};

/** failingProbeFiles is the same project, with one failing subtest. */
export const failingProbeFiles = {
  "package.json": `{ "name": "probe", "private": true }\n`,
  "a.test.js": fixture(`throw new Error("sub test is broken");`),
};

/**
 * ranOf lists the tests whose body printed "RAN name", in the order of the
 * output (the TAP reporter puts "# " in front of such a line).
 */
export function ranOf(stdout: string): string[] {
  const out: string[] = [];
  for (const line of stdout.split("\n")) {
    const text = line.trim().replace(/^# /, "");
    if (text.startsWith("RAN ")) {
      out.push(text.slice("RAN ".length));
    }
  }
  return out;
}

/** Probe is what one `node --test` run with a name pattern did. */
export interface Probe {
  /** status is the exit code of node. */
  status: number | null;
  /** ran are the tests whose body ran, in the order they ran. */
  ran: string[];
}

/** probeFolder writes the files of a probe into a new folder. */
export function probeFolder(
  t: Where,
  files: Readonly<Record<string, string>>,
): string {
  const dir = tempDir(t);
  writeFiles(dir, files);
  return dir;
}

/**
 * probePattern runs `node --test` with one name pattern, or with none (null),
 * on a.test.js of the folder.
 */
export function probePattern(
  runNode: RunNode,
  dir: string,
  pattern: string | null,
): Probe {
  const args = ["--test", "--test-reporter=spec"];
  if (pattern !== null) {
    args.push(`--test-name-pattern=${pattern}`);
  }
  args.push("a.test.js");
  const r = runNode(dir, args);
  return { status: r.status, ran: ranOf(r.stdout) };
}

/**
 * subtests are the subtests of the probe with the tests around them, the
 * outermost first: what the body of a test has to run for the subtest to run.
 */
export const subtests: Readonly<Record<string, readonly string[]>> = {
  "sub test": ["top level"],
  deep: ["top level", "nested"],
};

/**
 * subtestPatterns are the name patterns that could address one subtest: the
 * subtest's name, its name with the names around it, anchored or not, and
 * patterns that also match the test around it.
 */
export function subtestPatterns(name: string): string[] {
  const around = subtests[name] ?? [];
  const full = [...around, name].join(" ");
  return [
    `^${full}$`,
    `^${name}$`,
    name,
    full,
    `^(${around.join("|")}|${name})$`,
    `${around[0] ?? ""}|${name}`,
  ];
}

/**
 * runsOnly says whether a run ran the subtest and nothing but it and the
 * bodies of the tests around it.
 */
export function runsOnly(p: Probe, name: string): boolean {
  const around = subtests[name] ?? [];
  return (
    p.ran.includes(name) &&
    p.ran.every((x) => x === name || around.includes(x)) &&
    p.ran.length === around.length + 1
  );
}

/**
 * assertPatternFacts is what the tool relies on, checked with one Node:
 * no name pattern runs exactly one subtest, so the command of a subtest runs
 * its top level test with the pattern of that test; a top level test and a
 * test in a `describe` block are addressed by their full title; two tests
 * with one name cannot be told apart. It throws with the pattern that
 * contradicts the table when a Node major can address a subtest.
 */
export function assertPatternFacts(runNode: RunNode, dir: string): void {
  for (const name of Object.keys(subtests)) {
    for (const pattern of subtestPatterns(name)) {
      const p = probePattern(runNode, dir, pattern);
      assert.equal(
        runsOnly(p, name),
        false,
        `the pattern ${pattern} runs only the subtest ${name} on this Node: ${p.ran.join(", ")}. Teach nativeTestRerun to use it for this Node major.`,
      );
    }
  }

  const parent = probePattern(runNode, dir, "^top level$");
  assert.deepEqual(parent.ran, ["top level", "sub test", "nested", "deep"]);
  assert.equal(parent.status, 0);

  assert.deepEqual(probePattern(runNode, dir, "^suite case$").ran, ["case"]);
  assert.deepEqual(probePattern(runNode, dir, "^dup$").ran, ["dup 1", "dup 2"]);
  assert.equal(probePattern(runNode, dir, "^no such test$").ran.length, 0);
}
