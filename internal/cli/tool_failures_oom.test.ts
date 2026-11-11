import assert from "node:assert/strict";
import { test } from "node:test";

import { findingsOf, lintReport } from "./lint.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import {
  artifactText,
  execution,
  killed,
  othersCompleted,
} from "./tool_failures.testutil.ts";

// Seam A with the stand-in docker: a tool that the kernel kills for memory is
// reported as that. Each test sets the out-of-memory flag of one container and
// asserts on the Check's status, its reason code and that the tool's text is
// Evidence, and that the other Checks complete. The tests pin what `main` does
// today; spec 25 changes the wording of two reasons (the Knip second run and a
// c8 failure), not these.

test("a Suite container that the kernel killed for memory gives tests.existing the out-of-memory reason, with the runner's text in its log", async (t) => {
  const original = copyProject(t, "node-test");

  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    {
      containers: [
        { match: { name: "tests-c-0002", cmd: "--test" }, ...killed },
      ],
    },
  );

  const e = execution(r, "tests.existing");
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "out_of_memory");
  assert.match(e.reason ?? "", /ran out of its 4096 MB of memory/);
  assert.equal(e.tool?.exit_code, 137);
  // The runner's streams are Evidence in the command log.
  assert.match(
    artifactText(r, e, "test-output.log"),
    /Killed: stand-in out of memory/,
  );
  // The tests that were not run are no Finding and no Gate of the project.
  assert.deepEqual(findingsOf(lintReport(r), "tests.existing"), []);
  assert.equal(e.gate, 0);
  othersCompleted(r, ["tests.existing"]);
  assert.equal(r.code, 2, r.stderr);
  r.docker.assertNothingLeft();
});

test("tsc that the kernel killed for memory gives types.javascript a tool failure with the out-of-memory reason", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original], {
    containers: [{ match: { cmd: "typescript7/bin/tsc" }, ...killed }],
  });

  const e = execution(r, "types.javascript");
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "tsc_failed");
  assert.match(
    e.reason ?? "",
    /^tsc ran out of memory: Killed: stand-in out of memory/,
  );
  assert.deepEqual(findingsOf(lintReport(r), "types.javascript"), []);
  assert.equal(e.gate, 0);
  othersCompleted(r, ["types.javascript"]);
  assert.equal(r.code, 2, r.stderr);
});

test("tsc that the kernel killed for memory gives types.strictness a tool failure that names the run", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original], {
    containers: [{ match: { name: "strictness-basic-c-0002" }, ...killed }],
  });

  const e = execution(r, "types.strictness");
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "tsc_failed");
  assert.match(
    e.reason ?? "",
    /^strictness-basic ran out of memory: Killed: stand-in out of memory/,
  );
  assert.deepEqual(findingsOf(lintReport(r), "types.strictness"), []);
  othersCompleted(r, ["types.strictness"]);
  assert.equal(r.code, 2, r.stderr);
});

test("Knip that the kernel killed for memory gives quality.unused the out-of-memory reason with Knip's text", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original], {
    containers: [{ match: { cmd: "knip/bin/knip.js" }, ...killed }],
  });

  const e = execution(r, "quality.unused");
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "knip_failed");
  assert.match(
    e.reason ?? "",
    /^Knip ran out of memory: Knip exited with 137: .*Killed: stand-in out of memory/,
  );
  assert.deepEqual(findingsOf(lintReport(r), "quality.unused"), []);
  othersCompleted(r, ["quality.unused"]);
  assert.equal(r.code, 2, r.stderr);
});
