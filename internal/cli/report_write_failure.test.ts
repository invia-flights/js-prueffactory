import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a Run whose Report cannot be written, as the
// user sees it. A folder stands where report.md goes, put there when the Run's
// first progress line appears, so the last-but-one file of the Report fails.

// unwritableRun drives a Run into a report folder where a folder stands in
// the way of report.md. When removeBlocker is true the folder is removed again
// as soon as the error is printed, which leaves the Run's own state alone.
async function unwritableRun(
  t: TestContext,
  options: { removeBlocker: boolean; nested?: boolean },
) {
  const original = copyProject(t, "typed-js-handlers");
  const parent = tempDir(t);
  const out = options.nested
    ? join(parent, "made", "by", "the", "run")
    : join(parent, "report");
  const blocker = join(out, "report.md");
  let placed = false;
  const r = await standInRun(
    t,
    ["test", original, "--output-dir", out, "--format", "json,markdown"],
    {},
    {
      onStderrLine: (line) => {
        if (!placed && existsSync(out)) {
          placed = true;
          mkdirSync(blocker);
        }
        if (options.removeBlocker && line.includes("cannot write report.md")) {
          rmdirSync(blocker);
        }
      },
    },
  );
  assert.ok(placed, "the folder never appeared");
  return { r, out, parent };
}

test("a Report that cannot be written ends with exit 3, names the cause and the removed files on stderr and leaves no file of the Report and no marker", async (t) => {
  const { r, out } = await unwritableRun(t, { removeBlocker: false });

  assert.equal(r.code, 3);
  assert.equal(r.stdout, "", "a path of a Report that is not there");
  assert.match(
    r.stderr,
    /js-prueffactory: cannot write report\.md: rename .*: is a directory\nremoved:\n(?: {2}.*\n)* {2}report\.schema\.json(?:\n|$)/,
  );
  // Only the folder the test put there is left: no report.json that says
  // anything about the exit code, no schema, no artifacts, no marker.
  assert.deepEqual(readdirSync(out), ["report.md"]);
  r.docker.assertNothingLeft();
  assert.deepEqual(readdirSync(r.tmp), [], "the Snapshot copy is left");
});

test("a Report that cannot be written removes the report folder the Run created, with its parents", async (t) => {
  const { r, out, parent } = await unwritableRun(t, {
    removeBlocker: true,
    nested: true,
  });

  assert.equal(r.code, 3);
  assert.match(r.stderr, /cannot write report\.md: /);
  assert.equal(existsSync(out), false, "the report folder is left");
  assert.equal(existsSync(dirname(out)), false, "a parent is left");
  assert.deepEqual(readdirSync(parent), []);
});
