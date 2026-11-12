// An error nothing planned for ends the real program with exit code 3 after
// its cleanup, never with 1, which means "a Gate fired". The program runs as a
// child process with the stand-in docker; a module passed with --import makes
// it fail at a moment the test names (see the module for why no stand-in
// answer does that).
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import { copyProject } from "../../internal/cli/realrun.testutil.ts";
import { standInEnv } from "../../internal/cli/standin_run.testutil.ts";
import { standInDocker } from "../../internal/testkit/docker.testutil.ts";
import {
  startProgram,
  type ProgramResult,
} from "../../internal/testkit/process.testutil.ts";

const preload = pathToFileURL(
  join(
    import.meta.dirname,
    "../../internal/testkit/internal_failure.preload.testutil.ts",
  ),
).href;

// hung is the Check container that never answers: the Run is in the middle of
// its work, with containers, a network, volumes, a Snapshot copy and a report
// folder, when the failure comes.
const hung = "njsscan-c-0002";

interface Failed {
  r: ProgramResult;
  made: { containers: string[]; networks: string[]; volumes: string[] };
  removed: { containers: string[]; networks: string[]; volumes: string[] };
  assertNothingLeft: () => void;
  tmp: string;
  out: string;
}

async function runThatFails(
  t: TestContext,
  mode: "uncaught" | "rejection" | "progress",
  after: string,
): Promise<Failed> {
  const original = copyProject(t, "typed-js-handlers");
  // The failure of the Run's own work comes after the last Check, so that
  // Check cannot hang.
  const docker = standInDocker(t, {
    containers:
      mode === "progress" ? [] : [{ match: { name: hung }, hang: true }],
  });
  const tmp = tempDir(t);
  const out = join(tempDir(t), "made", "by", "the", "run");
  const program = startProgram(t, {
    args: ["test", original, "--output-dir", out],
    env: {
      ...standInEnv(t, docker, tmp),
      JSPF_FAIL_MODE: mode,
      JSPF_FAIL_RECORD: join(docker.dir, "..", "data", "state", "calls"),
      JSPF_FAIL_AFTER: after,
    },
    execArgv: ["--import", preload],
    timeoutMs: 180_000,
  });
  const r = await program.result;
  return {
    r,
    made: docker.created(),
    removed: docker.removed(),
    assertNothingLeft: () => {
      docker.assertNothingLeft();
    },
    tmp,
    out,
  };
}

// assertEndedOnInternalError checks everything a user and a script see.
function assertEndedOnInternalError(f: Failed, message: RegExp): void {
  const { r } = f;
  assert.equal(r.timedOut, false, r.stderr);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, "", "a report folder was printed");
  // The block starts with the words and shows the message and the stack.
  const at = r.stderr.indexOf("\ninternal error: ");
  assert.ok(at >= 0, `no internal error block: ${r.stderr}`);
  const block = r.stderr.slice(at + 1);
  assert.match(block, message);
  assert.match(block, /\n {4}at /, "no stack");
  // The block is the end of stderr: the stack is its last line.
  assert.match(r.stderr.trimEnd().split("\n").at(-1) ?? "", /^ {4}at /);
  // Everything the Run made is removed, and so are its folders.
  assert.ok(f.made.containers.length > 0, "the Run made no container");
  assert.deepEqual(f.removed.containers, f.made.containers);
  f.assertNothingLeft();
  assert.deepEqual(readdirSync(f.tmp), [], "the Snapshot copy is left");
  assert.equal(existsSync(f.out), false, "the report folder is left");
  assert.equal(
    existsSync(join(f.out, "..", "..", "..", "..", "made")),
    false,
    "a parent of the report folder is left",
  );
}

test("an uncaught exception outside every promise in the middle of a Run exits 3 after removing everything", async (t) => {
  assertEndedOnInternalError(
    await runThatFails(t, "uncaught", hung),
    /injected uncaught exception/,
  );
});

test("an unhandled rejection in the middle of a Run exits 3 after removing everything", async (t) => {
  assertEndedOnInternalError(
    await runThatFails(t, "rejection", hung),
    /injected unhandled rejection/,
  );
});

test("an error that ends the Run's work exits 3 with an internal error block and removes everything", async (t) => {
  assertEndedOnInternalError(
    await runThatFails(t, "progress", "the Original is unchanged"),
    /injected failure in the Run/,
  );
});
