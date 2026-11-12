// A closed terminal or a dropped SSH session sends SIGHUP. The real program
// against a real Docker daemon must end like Ctrl-C: exit code 130, a Report
// marked cancelled, and no container, network or volume of the Run left.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { tempDir } from "../../internal/cli/cli.testutil.ts";
import {
  assertNoRunResources,
  copyProject,
  forceRemoveRun,
  runIDFromProgress,
} from "../../internal/cli/realrun.testutil.ts";
import { startProgram } from "../../internal/testkit/process.testutil.ts";

test("SIGHUP to a real Run cancels it: exit 130, a cancelled Report, nothing with the Run's label left", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const tmp = tempDir(t);
  const out = join(tempDir(t), "reports", "run");
  const program = startProgram(t, {
    args: ["test", original, "--output-dir", out],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: tmp,
      XDG_STATE_HOME: tempDir(t),
      DOCKER_HOST: process.env.DOCKER_HOST ?? "",
      DOCKER_CONTEXT: process.env.DOCKER_CONTEXT ?? "",
      DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? "",
    },
    timeoutMs: 600_000,
  });

  await program.signalWhen(
    "SIGHUP",
    () => program.stderr.includes("running syntax.parse"),
    "the first Check to start",
    600_000,
  );
  const r = await program.result;

  const id = runIDFromProgress(r.stderr);
  t.after(() => {
    forceRemoveRun(id);
  });
  assert.equal(r.timedOut, false, r.stderr);
  assert.equal(r.code, 130, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(r.stdout.trim(), out);
  assert.deepEqual(check(out), []);
  assertNoRunResources(id);
  assert.deepEqual(readdirSync(tmp), [], "the Snapshot copy is left");
});
