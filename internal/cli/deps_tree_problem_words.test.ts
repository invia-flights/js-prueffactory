// deps.tree files a problem of the installed tree under npm's own word (spec
// checks-find-what-they-say, ticket 09, finding X10): the text before the
// first colon of a problem line decides, never a package name. The two
// documents of testdata/npm/11.17.0-ls-peer-* are answers of the real npm
// 11.17.0 (`npm ls --all --json`) on a package that has a peer dependency
// that is missing and on one whose peer dependency is installed in a version
// that does not satisfy it; the folder of the recording machine was changed
// to the one of the container (/work). The ls.js of npm 11.19.1 writes the
// same fields for these cases. Docker was not available to record them from
// the pinned image itself.
//
// What the documents show: npm marks a peer problem nowhere. A missing peer is
// a `missing:` line and an item `{required, missing: true}`; a conflicting
// peer is an `invalid:` line and an item `{invalid: "\"^17.0.0\" from
// node_modules/foo"}`. Neither names the kind of the edge, so the Findings
// have the rules of their words: deps-missing and deps-invalid.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runInPackage } from "../checks/unreadable_output.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { findingsOf, full, oneExecution } from "./suites.testutil.ts";

const check = "deps.tree";
const lsCommand = "npm ls --all --json";

function recorded(name: string): { stdout: string; stderr: string } {
  const file = (stream: string): string =>
    readFileSync(
      join(
        import.meta.dirname,
        "testdata",
        "npm",
        `11.17.0-ls-${name}.${stream}.txt`,
      ),
      "utf8",
    );
  return { stdout: file("stdout"), stderr: file("stderr") };
}

// document is what npm ls --all --json prints for a list of problem lines.
function document(problems: string[]): string {
  return JSON.stringify({ version: "1.0.0", name: "x", problems });
}

// rulesOf runs deps.tree through a whole Run against an npm that answers with
// stdout and returns the rule of each Finding by the problem it reports.
async function rulesOf(
  t: Parameters<typeof standInRun>[0],
  stdout: string,
): Promise<Record<string, string | null>> {
  const original = copyProject(t, "clean-mocha");
  const r = await standInRun(t, ["test", original, "--only", check], {
    containers: [{ match: { cmd: lsCommand }, exit: 1, stdout }],
  });
  const s = full(r);
  assert.equal(oneExecution(s, check).status, "completed", r.stderr);
  return Object.fromEntries(
    findingsOf(s, check).map((f) => [f.evidence[0]?.text ?? "", f.rule_id]),
  );
}

test("extraneous: peerjs and missing: simple-peer keep the words npm gave them, not a peer rule", async (t) => {
  const rules = await rulesOf(
    t,
    document([
      "extraneous: peerjs@1.5.4 /work/node_modules/peerjs",
      "missing: simple-peer@^9, required by x@1.0.0",
    ]),
  );
  assert.deepEqual(rules, {
    "extraneous: peerjs@1.5.4 node_modules/peerjs": "deps-extraneous",
    "missing: simple-peer@^9, required by x@1.0.0": "deps-missing",
  });
});

for (const [name, word, rule] of [
  ["missing peer dependency", "peer-missing", "deps-missing"],
  ["conflicting peer dependency", "peer-conflict", "deps-invalid"],
] as const) {
  test(`a ${name}, as the recorded npm document shows it, is filed under the word of its line (${rule})`, async (t) => {
    const answer = recorded(word);
    const original = copyProject(t, "clean-mocha");
    const r = await standInRun(t, ["test", original, "--only", check], {
      containers: [{ match: { cmd: lsCommand }, exit: 1, ...answer }],
    });
    const s = full(r);
    assert.equal(oneExecution(s, check).status, "completed", r.stderr);
    const found = findingsOf(s, check);
    assert.deepEqual(
      found.map((f) => f.rule_id),
      [rule],
    );
    assert.ok(
      found[0]?.message.includes(rule === "deps-missing" ? "react" : "18.0.0"),
      found[0]?.message,
    );
  });
}

// The package name never decides: every name that holds a word of the rules
// is used in every kind of problem line.
const names = ["peer", "peer-deps", "missing", "invalid", "extraneous"];
const kinds: [string, (name: string) => string, string][] = [
  [
    "missing",
    (n) => `missing: ${n}@^1.0.0, required by x@1.0.0`,
    "deps-missing",
  ],
  [
    "invalid",
    (n) => `invalid: ${n}@2.0.0 /work/node_modules/${n}`,
    "deps-invalid",
  ],
  [
    "extraneous",
    (n) => `extraneous: ${n}@1.0.0 /work/node_modules/${n}`,
    "deps-extraneous",
  ],
];

for (const [kind, line, rule] of kinds) {
  test(`a ${kind} line of a package named peer, peer-deps, missing, invalid or extraneous is ${rule}`, async (t) => {
    const pkg = {
      "package.json": '{"name":"x","version":"1.0.0"}',
      "index.js": "module.exports = 1;\n",
    };
    const lines = names.map((n) => line(n));
    const res = await runInPackage(t, check, pkg, () => ({
      exitCode: 1,
      stdout: document(lines),
    }));
    assert.equal(res.status, "completed", res.reason ?? "");
    assert.deepEqual(
      (res.findings ?? []).map((f) => f.rule_id),
      names.map(() => rule),
    );
  });
}

test("a line that starts with a word npm does not use for a tree problem is the rule deps-problem", async (t) => {
  const rules = await rulesOf(
    t,
    document([
      "peer: react@^17 is wanted by foo@1.0.0",
      "error in /work: Failed to parse root package.json",
      "invalid react@18.0.0 without a colon after the word",
      "Missing: react@^17, required by x@1.0.0",
    ]),
  );
  assert.deepEqual(Object.values(rules), [
    "deps-problem",
    "deps-problem",
    "deps-problem",
    "deps-problem",
  ]);
});

test("npm 6's own word for a missing peer dependency, peer dep missing, is deps-peer-conflict", async (t) => {
  const rules = await rulesOf(
    t,
    document(["peer dep missing: react@^17, required by foo@1.0.0"]),
  );
  assert.deepEqual(Object.values(rules), ["deps-peer-conflict"]);
});
