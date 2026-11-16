import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  findingsIn,
  type ParseExecution,
  parseReport,
} from "./parse.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a tool answers with a result as large as a
// hostile project can make it. The Check reads it and reports; the size of the
// answer never ends the Check as "the Check panicked". The stand-in plays the
// compare step of the schema.drift helper and ShellCheck.

/** driftCompare is what the compare helper of schema.drift prints. */
function driftCompare(changed: { path: string; content: string }[]): string {
  return JSON.stringify({
    changed: changed.map((f) => ({
      path: f.path,
      size: Buffer.byteLength(f.content),
      content: Buffer.from(f.content).toString("base64"),
      too_large: false,
    })),
    created: [],
    limits: { max_file: 4 * 1024 * 1024, max_total: 12 * 1024 * 1024 },
  });
}

function driftRun(
  t: TestContext,
  original: string,
  compare: string,
): Promise<StandInRun> {
  return standInRun(t, ["test", original, "--only", "schema.drift"], {
    containers: [
      { match: { cmd: "schema-drift.js manifest" }, stdout: '{"files":{}}' },
      { match: { cmd: "schema-drift.js compare" }, stdout: compare },
    ],
  });
}

/** rootDrift is the execution of schema.drift in the root package. */
function rootDrift(r: StandInRun): ParseExecution {
  const s = parseReport(r);
  const root = s.contexts.find((c) => c.kind === "package" && c.path === ".");
  assert.ok(root, "no root package");
  const e = s.checks.find(
    (c) => c.check_id === "schema.drift" && c.context_id === root.id,
  );
  assert.ok(e, "no execution of schema.drift in the root package");
  return e;
}

test("schema.drift reports the drift of a generated JSON array of 70,000 entries", async (t) => {
  const original = copyProject(t, "schema-drift");
  const entries = Array.from({ length: 70_000 }, (_, i) => String(i));

  const r = await driftRun(
    t,
    original,
    driftCompare([
      { path: "schemas/user.json", content: `[${entries.join(",")}]` },
    ]),
  );

  const e = rootDrift(r);
  assert.equal(e.status, "completed", e.reason ?? "");
  const changed = findingsIn(parseReport(r), "schema.drift").filter(
    (f) =>
      f.context_id === e.context_id && f.rule_id === "schema-drift.changed",
  );
  assert.deepEqual(
    changed.map((f) => f.locations[0]?.path),
    ["schemas/user.json"],
  );
});

test("schema.drift reports a file with 125,000 lines between its first and its last change", async (t) => {
  const original = copyProject(t, "schema-drift");
  const lines = (first: string, last: string): string => {
    const out = [first];
    for (let i = 1; i < 124_999; i++) out.push(`line ${String(i)}`);
    out.push(last);
    return out.join("\n") + "\n";
  };
  writeFileSync(
    join(original, "schemas", "big.txt"),
    lines("first line", "last line"),
  );

  const r = await driftRun(
    t,
    original,
    driftCompare([
      {
        path: "schemas/big.txt",
        content: lines("first line changed", "last line changed"),
      },
    ]),
  );

  const e = rootDrift(r);
  assert.equal(e.status, "completed", e.reason ?? "");
  const s = parseReport(r);
  const changed = findingsIn(s, "schema.drift").filter(
    (f) =>
      f.context_id === e.context_id && f.rule_id === "schema-drift.changed",
  );
  assert.deepEqual(
    changed.map((f) => f.locations[0]?.path),
    ["schemas/big.txt"],
  );
  const artifact = s.artifacts.find((a) => a.path.endsWith("-big.txt.diff"));
  assert.ok(artifact, "no diff artifact");
  const diff = readFileSync(join(r.reportDir, artifact.path), "utf8");
  assert.ok(diff.startsWith("--- a/schemas/big.txt\n+++ b/schemas/big.txt\n"));
  assert.ok(diff.includes("+first line changed\n"), diff.slice(0, 500));
});

test("repository.shell of 130,000 ShellCheck comments ends partial with its Findings capped and a Limitation that names the cut", async (t) => {
  const original = copyProject(t, "repository-files");
  const comments = Array.from({ length: 130_000 }, (_, i) => ({
    file: "/snapshot/scripts/clean.sh",
    line: i + 1,
    column: 1,
    level: "style",
    code: 2086,
    message: `Double quote to prevent globbing and word splitting (${String(i)}).`,
  }));

  // ShellCheck runs once per dialect; only the bash run is flooded.
  const r = await standInRun(
    t,
    ["test", original, "--only", "repository.shell"],
    {
      containers: [
        {
          match: { name: "shellcheck-bash-1" },
          stdout: JSON.stringify({ comments }),
        },
        { match: { image: "shellcheck" }, stdout: '{"comments":[]}' },
      ],
    },
  );

  const s = parseReport(r);
  const e = s.checks.find((c) => c.check_id === "repository.shell");
  assert.ok(e, "no execution of repository.shell");
  assert.equal(e.status, "partial", reasonOf(r, "repository.shell"));
  assert.equal(e.reason_code, "check_could_not_run_on_some_files");
  assert.equal(
    e.reason,
    "some Findings are missing from this Check; see the Limitations",
  );
  assert.equal(findingsIn(s, "repository.shell").length, 2000);
  const cut = s.limitations.filter(
    (l) =>
      l.check_id === "repository.shell" && l.reason_code === "findings_cut",
  );
  assert.equal(cut.length, 1);
  assert.match(cut[0]?.message ?? "", /first 2000.*128000 more/);
});
