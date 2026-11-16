// The real program as a child process, for the ends of `list-checks` that no
// in-process call of cli.main can show: a reader that closes the pipe
// (`list-checks <path> | head -1`) and Ctrl-C (spec 16, ticket 02). The
// listing of the folder of test projects is a few hundred kilobytes, far more
// than a pipe holds, so the reader is gone while the program still writes.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import { longListingProject } from "../../internal/cli/listchecks.testutil.ts";
import {
  startProgram,
  type Program,
} from "../../internal/testkit/process.testutil.ts";
import { noDocker } from "../../internal/testkit/no_docker.testutil.ts";

// A program under load takes up to ten times as long as on an idle machine;
// these bounds catch a program that waits for something, not a slow machine.
const waitMs = 120_000;

const projects = join(import.meta.dirname, "../../testdata/projects");

function listChecks(t: TestContext, dir: string = projects): Program {
  return startProgram(t, {
    args: ["list-checks", dir],
    env: noDocker(t),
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

// The warning on stderr that list-checks can write is the one for a Check that
// fails while the tool decides whether it applies. No project text triggers it
// any more, so the program starts with a module that makes one Check throw.
const throwingCheck = pathToFileURL(
  join(
    import.meta.dirname,
    "../../internal/testkit/throwing_applicability.preload.testutil.ts",
  ),
).href;

function warningProgram(t: TestContext, dir: string): Program {
  return startProgram(t, {
    args: ["list-checks", dir],
    env: noDocker(t),
    execArgv: ["--import", throwingCheck],
    timeoutMs: 240_000,
  });
}

test("list-checks with a closed stderr drops its warnings and still prints the whole listing", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "package.json"), '{"name":"warns"}\n');

  const control = await warningProgram(t, dir).result;
  assert.equal(control.code, 0, control.stderr);
  assert.match(
    control.stderr,
    /^js-prueffactory: warning: package\.manifest failed in /m,
  );

  const program = warningProgram(t, dir);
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
