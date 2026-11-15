import assert from "node:assert/strict";
import { test } from "node:test";

import { background } from "../gocompat/context.ts";
import { Logger } from "../progress/progress.ts";
import { evidence } from "../resultset/helpers.testutil.ts";
import { StatusCompleted } from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import type { Snapshot } from "../snapshot/snapshot.ts";
import { assemble, finishReport } from "./assemble.ts";
import {
  entry,
  fakeCheck,
  Lines,
  planned,
  runState,
  selection,
} from "./engine.testutil.ts";
import { execResult, newExec } from "./execution.ts";

// The flag artifacts[].redacted lives in a WeakMap beside the objects that
// redaction changed (internal/resultset/replaced.ts), so it works only while
// nothing between the redaction and finalize copies those objects. The Run's
// own path is assemble (redaction, repair of the trusted fields) and then
// finishReport (finalize): this test walks it. A copy of an Evidence entry
// anywhere on it would make the flag read false and fail here.

// Made up, like every secret of this repository.
const secret = "sk_prod_Zq81xLw3Tn5RbV7mKd29";

test("a full-text Evidence artifact whose text had a replaced value says redacted: true after assemble and finalize", async (t) => {
  const r = runState(t, { log: new Logger(new Lines()) });
  r.redactor.add(secret);
  const p = planned({
    key: "k-tests.existing",
    entry: entry("tests.existing"),
    check: fakeCheck({ status: StatusCompleted }),
  });
  const e = newExec(p);
  e.status = StatusCompleted;
  const text =
    "line of tool output\n".repeat(400) +
    `token ${secret}\n` +
    "tail\n".repeat(400);
  r.results = [
    execResult(p, e, {
      findings: [
        newFinding({
          id: "f1",
          check_id: "tests.existing",
          title: "a title",
          evidence: [evidence("tool_output", text)],
        }),
      ],
    }),
  ];
  const snap = {
    algorithm: "test",
    dir: "/nonexistent-snapshot-dir",
    hash: "",
    fileCount: 0,
    excluded: [],
  } as unknown as Snapshot;
  if (r.proj === null) {
    throw new Error("runState gives a project");
  }

  const set = await assemble(r, background(), snap, r.proj, selection({}));
  finishReport(r, set);

  const full = set.artifacts.filter((a) =>
    a.path.startsWith("artifacts/evidence/"),
  );
  assert.equal(full.length, 1);
  const content = Buffer.from(full[0]?.content ?? []).toString("utf8");
  assert.ok(content.includes("[REDACTED]"));
  assert.ok(!content.includes(secret));
  assert.equal(full[0]?.redacted, true);
});
