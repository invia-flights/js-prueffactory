// Seam A for deps.engines on the made-up project `engines-lower-bound`
// (spec 19, ticket 16; finding Q12): `engines.node` is `>=22` and the code
// reads process.features.typescript, which came with Node 24.12. The package
// runs on Node 26 in this Run, where the API exists; the plugin judges against
// 22.0.0, the lowest version the range allows, and reports it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { findingsOf, lintReport, packageExecution } from "./lint.testutil.ts";
import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";

test("deps.engines reports an API of Node 24 for a package that says >=22 and names version 22.0.0", async (t) => {
  const original = copyProject(t, "engines-lower-bound");

  const r = await realRun(t, ["test", original, "--only", "deps.engines"]);

  const s = lintReport(r);
  const exec = packageExecution(r, s, "deps.engines");
  assert.equal(exec.status, "completed", `${String(exec.reason)}\n${r.stderr}`);
  const found = findingsOf(s, "deps.engines");
  assert.deepEqual(
    found.map((f) => [f.rule_id, f.severity, f.locations[0]?.path]),
    [["n/no-unsupported-features/node-builtins", "warning", "src/index.js"]],
  );
  assert.match(found[0]?.message ?? "", /process\.features\.typescript/);
  assert.match(found[0]?.message ?? "", /22\.0\.0/);
  // The plugin's data stops before the package's Node version.
  const notCovered = s.limitations.filter(
    (l) => l.reason_code === "node_features_not_covered",
  );
  assert.equal(notCovered.length, 1);
  assert.match(
    notCovered[0]?.message ?? "",
    /^The pinned eslint-plugin-n knows Node builtins up to \d+\.\d+\.\d+ and syntax up to \d+\.\d+\.\d+\. Newer features that Node 22 lacks are not reported\.$/,
  );
  assertNothingLeft(r);
});
