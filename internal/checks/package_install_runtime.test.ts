// A package Context without a Node runtime and without a reason for it is a
// state Discovery does not produce (a Node version it cannot run gives both
// `node: null` and an `installUnsupported`), but package.install must not end
// "unsupported" without a reason code: the Report's validation (spec 22,
// ticket 03) refuses that. The Run and list-checks give the same code and
// words.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Input } from "./input.ts";
import { impl, packageContext, tree } from "./checks.testutil.ts";

test("package.install without a Node runtime is unsupported with the code node_runtime_missing, in the Run and in list-checks alike", async (t) => {
  const proj = tree(t, { "package.json": '{"name":"demo"}' });
  const c = packageContext(proj, ".");
  assert.ok(c.package);
  assert.equal(c.package.installUnsupported, null);
  const context = { ...c, node: null };
  const check = impl("package.install");

  const listed = check.unsupported?.(proj, context);
  const result = await check.run(
    new AbortController().signal,
    new Input({
      project: proj,
      context,
      originalPath: "/orig",
      snapshotDir: proj.root,
    }),
  );

  assert.deepEqual(listed, {
    code: "node_runtime_missing",
    reason: "the package has no Node runtime to install with",
  });
  assert.deepEqual(
    [result.status, result.reasonCode, result.reason],
    ["unsupported", "node_runtime_missing", listed.reason],
  );
});
