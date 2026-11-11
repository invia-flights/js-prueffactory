// Seam A with a real Docker daemon: syntax.parse on the file kinds a project
// has (spec 23, L15; ticket 18). The project syntax-file-kinds holds a syntax
// error in a .mjs file, in a .cjs file, in a file with a shebang line and in a
// .js file of a sub-package with "type": "module", each next to a valid file.
// The same Findings come from the helper run under the host's Node in
// internal/checks/syntax_parse_helper.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { compareBytes } from "../gocompat/strings.ts";
import {
  assertNothingLeft,
  copyProject,
  realRun,
  treeFingerprint,
} from "./realrun.testutil.ts";
import { whole, wholeFindingsOf } from "./whole.testutil.ts";

test("syntax.parse gives one Gate per broken file of every kind, at the line of the error, and none for the valid files", async (t) => {
  const original = copyProject(t, "syntax-file-kinds");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", "syntax.parse"]);

  assert.equal(r.code, 1, r.stderr);
  const s = whole(r);
  const executions = s.checks.filter((e) => e.check_id === "syntax.parse");
  assert.deepEqual(
    executions.map((e) => [e.context_id, e.status]),
    [
      ["C-0002", "completed"],
      ["C-0003", "completed"],
    ],
  );
  const rows = wholeFindingsOf(s, "syntax.parse").map((f) => [
    f.locations[0]?.path ?? "",
    f.locations[0]?.start?.line,
    f.locations[0]?.start?.column,
    f.gate,
    f.rule_id,
  ]);
  rows.sort((a, b) => compareBytes(String(a[0]), String(b[0])));
  assert.deepEqual(rows, [
    ["bin/broken-tool.js", 4, 13, true, "SyntaxError"],
    ["packages/esm/src/broken.js", 3, 31, true, "SyntaxError"],
    ["packages/esm/src/sloppy.js", 3, 1, true, "SyntaxError"],
    ["src/broken.cjs", 5, 28, true, "SyntaxError"],
    ["src/broken.mjs", 3, 26, true, "SyntaxError"],
  ]);
  assert.equal(s.summary.gates, 5);

  assert.equal(treeFingerprint(original), before, "the Original changed");
  assertNothingLeft(r);
});
