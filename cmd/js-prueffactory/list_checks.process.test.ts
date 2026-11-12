// The real program as a child process, for the ends of `list-checks` that no
// in-process call of cli.main can show: a reader that closes the pipe
// (`list-checks <path> | head -1`) and Ctrl-C (spec 16, ticket 02). The
// listing of the folder of test projects is a few hundred kilobytes, far more
// than a pipe holds, so the reader is gone while the program still writes.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import {
  longListingProject,
  noDockerEnv,
} from "../../internal/cli/listchecks.testutil.ts";
import {
  startProgram,
  type Program,
} from "../../internal/testkit/process.testutil.ts";

// A program under load takes up to ten times as long as on an idle machine;
// these bounds catch a program that waits for something, not a slow machine.
const waitMs = 120_000;

const projects = join(import.meta.dirname, "../../testdata/projects");

function listChecks(t: TestContext, dir: string = projects): Program {
  return startProgram(t, {
    args: ["list-checks", dir],
    env: noDockerEnv(t),
    timeoutMs: 240_000,
  });
}

test("list-checks into a pipe that closes after the first line exits 0 with an empty stderr", async (t) => {
  const program = listChecks(t);
  program.closeStdoutAfterFirstData();

  const r = await program.result;

  assert.equal(r.timedOut, false, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(r.code, 0);
  assert.ok(
    r.stdout.startsWith("# js-prueffactory list-checks\n"),
    "the first line arrived whole",
  );
});

// warningProject is a project whose data file makes schema.compile fail while the
// tool decides whether it applies: list-checks then warns on stderr.
function warningProject(t: TestContext): string {
  const dir = tempDir(t);
  writeFileSync(join(dir, "package.json"), '{"name":"warns"}\n');
  writeFileSync(
    join(dir, "data.yaml"),
    `a: ${"[".repeat(5000)}${"]".repeat(5000)}\n`,
  );
  return dir;
}

test("list-checks with a closed stderr drops its warnings and still prints the whole listing", async (t) => {
  const dir = warningProject(t);

  const control = await listChecks(t, dir).result;
  assert.equal(control.code, 0, control.stderr);
  if (!control.stderr.includes("warning: ")) {
    t.skip(
      "the project of this test no longer makes list-checks warn; use another one",
    );
    return;
  }

  const program = listChecks(t, dir);
  // The program needs far longer than this to start, so the reader of stderr
  // is gone before its first warning.
  program.closeStderr();
  const r = await program.result;

  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, control.stdout, "the listing is complete");
});

test("SIGINT while list-checks prints a long listing exits 130 at once and prints nothing more", async (t) => {
  // The control gives the size of a whole listing.
  const dir = longListingProject(t, 400);
  const control = listChecks(t, dir);
  const program = listChecks(t, dir);
  // The reader takes the first chunk and then stops reading, so the output
  // of the program waits in a full pipe.
  program.stallStdoutAfterFirstData();

  await program.waitFor(
    () => program.stdout.length > 0,
    "the first output",
    waitMs,
  );
  program.signal("SIGINT");
  const r = await program.result;
  const whole = await control.result;

  assert.equal(r.timedOut, false, r.stderr);
  assert.equal(r.code, 130, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(r.stderr, "");
  assert.ok(
    r.stdout.length < whole.stdout.length,
    `the whole listing was printed: ${String(r.stdout.length)} bytes`,
  );
});
