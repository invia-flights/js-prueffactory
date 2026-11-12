// Seam A with a real Docker daemon: a project whose test allocates without
// limit is stopped at the memory limit of its container (4 GB, with no swap
// beyond it), and the Suite ends with the reason `out_of_memory`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import { full, oneExecution, writeFiles } from "./suites.testutil.ts";

test("a test that allocates without limit is stopped at the memory limit", async (t) => {
  const original = copyProject(t, "node-test");
  writeFiles(original, {
    "test/math.test.js":
      "'use strict';\n\nconst test = require('node:test');\n\n" +
      "test('allocates until it is stopped', () => {\n" +
      "  const held = [];\n" +
      "  for (;;) {\n" +
      "    held.push(Buffer.alloc(1 << 20, 1));\n" +
      "  }\n" +
      "});\n",
  });

  const r = await realRun(t, ["test", original, "--only", "tests.existing"]);

  assertNothingLeft(r);
  const e = oneExecution(full(r), "tests.existing");
  assert.equal(e.status, "partial", r.stderr);
  assert.equal(e.reason_code, "out_of_memory");
});
