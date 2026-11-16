// Seam A with a real Docker daemon: a package.json that only marks the module
// type is no package (spec 19, ticket 02, finding G13). The project
// marker-manifest has a root package and `src/esm/package.json` with
// `{"type": "module"}`. The Report has one package Context and one install,
// and syntax.parse reads the file with `import` syntax below the marker as an
// ES module and reports nothing. Not run without a Docker daemon.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertNothingLeft,
  copyProject,
  realRun,
  treeFingerprint,
} from "./realrun.testutil.ts";
import { whole, wholeFindingsOf } from "./whole.testutil.ts";

test("a marker manifest costs no second package, no second install and no Finding", async (t) => {
  const original = copyProject(t, "marker-manifest");
  const before = treeFingerprint(original);

  const r = await realRun(t, [
    "test",
    original,
    "--only",
    "package.install,syntax.parse",
  ]);

  assert.equal(r.code, 0, r.stderr);
  const s = whole(r);
  assert.deepEqual(
    s.contexts.map((c) => [c.id, c.kind]),
    [
      ["C-0001", "project"],
      ["C-0002", "package"],
    ],
  );
  for (const id of ["package.install", "syntax.parse"]) {
    const runs = s.checks.filter(
      (e) => e.check_id === id && e.applicability === "applicable",
    );
    assert.deepEqual(
      runs.map((e) => [e.context_id, e.status]),
      [["C-0002", "completed"]],
      id,
    );
  }
  assert.deepEqual(wholeFindingsOf(s, "syntax.parse"), []);
  assert.equal(s.summary.gates, 0);

  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});
