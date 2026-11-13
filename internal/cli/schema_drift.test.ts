// Seam A with the stand-in docker for schema.drift (spec 19, ticket 21;
// finding P11 and P15): what a Run says about generated files that were not
// compared, how the files are compared, and a generator that does not end.
// The stand-in plays the helper steps (manifest and compare) and the
// generator scripts; schema_drift.docker.test.ts runs the real ones.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Answer } from "../testkit/docker.testutil.ts";
import {
  findingsIn,
  type ParseExecution,
  type ParseFinding,
  parseReport,
} from "./parse.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const MiB = 1024 * 1024;

/** driftFile is one file of the compare answer, with its generated content. */
function generatedFile(
  path: string,
  content: string,
): { path: string; size: number; content: string; too_large: boolean } {
  return {
    path,
    size: Buffer.byteLength(content),
    content: Buffer.from(content).toString("base64"),
    too_large: false,
  };
}

/** compareAnswer is what the compare step prints, with the helper's limits. */
function compareAnswer(
  changed: object[],
  limits = { max_file: 4 * MiB, max_total: 12 * MiB },
): string {
  return JSON.stringify({ changed, created: [], limits });
}

/** onePackage is the schema-drift project without its nested package. */
function onePackage(t: TestContext): string {
  const original = copyProject(t, "schema-drift");
  rmSync(join(original, "tools"), { recursive: true });
  return original;
}

function driftRun(
  t: TestContext,
  original: string,
  compare: string,
  generators: Answer = {},
): Promise<StandInRun> {
  return standInRun(t, ["test", original, "--only", "schema.drift"], {
    containers: [
      { match: { cmd: "schema-drift.js manifest" }, stdout: '{"files":{}}' },
      { match: { cmd: "schema-drift.js compare" }, stdout: compare },
      { match: { cmd: "node scripts/" }, ...generators },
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

function changedFindings(r: StandInRun): ParseFinding[] {
  return findingsIn(parseReport(r), "schema.drift").filter(
    (f) => f.rule_id === "schema-drift.changed",
  );
}

test("a generated file over the helper's limits is named with the limits the helper stated and the Check is partial", async (t) => {
  const r = await driftRun(
    t,
    onePackage(t),
    compareAnswer([
      { path: "schemas/big.json", size: 5 * MiB, too_large: true },
    ]),
  );

  const e = rootDrift(r);
  assert.deepEqual(
    [e.status, e.reason_code],
    ["partial", "files_too_large_to_compare"],
    r.stderr,
  );
  const limitations = parseReport(r).limitations.filter(
    (l) => l.check_id === "schema.drift",
  );
  assert.deepEqual(
    limitations.map((l) => l.reason_code),
    ["files_too_large_to_compare"],
  );
  const message = limitations[0]?.message ?? "";
  assert.ok(message.includes("schemas/big.json"), message);
  assert.ok(
    message.includes("4 MiB for one file and 12 MiB for all changed files"),
    message,
  );
  assert.ok(!message.includes("16 MiB"), message);
});

test("the Limitation words the limits as the helper stated them, not from a number of its own", async (t) => {
  const r = await driftRun(
    t,
    onePackage(t),
    compareAnswer(
      [{ path: "schemas/big.json", size: 3 * MiB, too_large: true }],
      { max_file: 2 * MiB, max_total: 6 * MiB },
    ),
  );

  const message =
    parseReport(r).limitations.find((l) => l.check_id === "schema.drift")
      ?.message ?? "";
  assert.ok(
    message.includes("2 MiB for one file and 6 MiB for all changed files"),
    message,
  );
});

test("a generated YAML file with another key order and a text file with CRLF line endings are no drift", async (t) => {
  const original = onePackage(t);
  writeFileSync(
    join(original, "schemas", "config.yaml"),
    "name: shop\nlimits:\n  rows: 10\n  cols: 4\n",
  );
  writeFileSync(join(original, "schemas", "notes.txt"), "one\ntwo\nthree\n");

  const r = await driftRun(
    t,
    original,
    compareAnswer([
      generatedFile(
        "schemas/config.yaml",
        "limits:\n  cols: 4\n  rows: 10\nname: shop\n",
      ),
      generatedFile("schemas/notes.txt", "one\r\ntwo\r\nthree\r\n"),
    ]),
  );

  const e = rootDrift(r);
  assert.equal(e.status, "completed", e.reason ?? "");
  assert.deepEqual(changedFindings(r), []);
});

test("a YAML file with a changed value and a text file with a changed line are drift, and each Finding says what was compared", async (t) => {
  const original = onePackage(t);
  writeFileSync(
    join(original, "schemas", "config.yaml"),
    "name: shop\nlimits:\n  rows: 10\n  cols: 4\n",
  );
  writeFileSync(join(original, "schemas", "notes.txt"), "one\ntwo\nthree\n");

  const r = await driftRun(
    t,
    original,
    compareAnswer([
      generatedFile(
        "schemas/config.yaml",
        "limits:\n  cols: 4\n  rows: 11\nname: shop\n",
      ),
      generatedFile("schemas/notes.txt", "one\r\nTWO\r\nthree\r\n"),
    ]),
  );

  const byPath = new Map(
    changedFindings(r).map((f) => [f.locations[0]?.path, f]),
  );
  assert.deepEqual([...byPath.keys()].sort(), [
    "schemas/config.yaml",
    "schemas/notes.txt",
  ]);
  const yamlMessage = byPath.get("schemas/config.yaml")?.message ?? "";
  assert.ok(yamlMessage.includes("compared as parsed values"), yamlMessage);
  assert.ok(!yamlMessage.includes("compared as text"), yamlMessage);
  const textMessage = byPath.get("schemas/notes.txt")?.message ?? "";
  assert.ok(
    textMessage.includes("compared as text, with CRLF and LF line endings"),
    textMessage,
  );
  assert.ok(!textMessage.includes("parsed values"), textMessage);
});

test("a generator that does not end is stopped at its limit and named, and the next generator is compared", async (t) => {
  // Two generators, run in name order: gen:hang never ends, gen:schema writes.
  const original = copyProject(t, "generator-does-not-end");
  const content = '{"title":"User","type":"object"}';

  const started = Date.now();
  const r = await standInRun(
    t,
    ["test", original, "--only", "schema.drift"],
    {
      containers: [
        { match: { cmd: "schema-drift.js manifest" }, stdout: '{"files":{}}' },
        {
          match: { cmd: "schema-drift.js compare" },
          stdout: compareAnswer([generatedFile("schemas/user.json", content)]),
        },
        { match: { cmd: "node scripts/hang.js" }, hang: true },
      ],
    },
    { limits: { generatorMs: 1_500, checkMs: 120_000 } },
  );

  assert.ok(
    Date.now() - started < 60_000,
    "the Run waited for the hung generator",
  );
  const e = rootDrift(r);
  assert.deepEqual(
    [e.status, e.reason_code],
    ["partial", "generator_not_finished"],
    r.stderr,
  );
  const limitation = parseReport(r).limitations.find(
    (l) => l.reason_code === "generator_not_finished",
  );
  assert.ok(limitation, "no Limitation generator_not_finished");
  assert.equal(limitation.check_id, "schema.drift");
  assert.ok(limitation.message.includes("gen:hang"), limitation.message);
  assert.ok(!limitation.message.includes("gen:schema"), limitation.message);
  // The second generator ran and its file is compared with the committed one.
  assert.deepEqual(
    changedFindings(r).map((f) => f.locations[0]?.path),
    ["schemas/user.json"],
  );
  const ran = r.docker
    .lines()
    .filter((l) => l.includes("node scripts/gen-schema.js"));
  assert.ok(ran.length > 0, "the second generator did not run");
});
