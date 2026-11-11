import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a Run whose Report fails its own
// validation, as the user sees it. The schema says docker.cpus is an integer
// of 0 or more; a daemon that answers with -1 CPUs gives a Report the tool
// must not hand out.

// invalidRun drives a Run that ends in an invalid Report into a report folder
// of its own.
async function invalidRun(t: TestContext, format?: string) {
  const original = copyProject(t, "typed-js-handlers");
  const out = join(tempDir(t), "report");
  const args = ["test", original, "--output-dir", out];
  if (format !== undefined) {
    args.push("--format", format);
  }
  const r = await standInRun(t, args, { daemon: { cpus: -1 } });
  return { r, out };
}

test("a Report that fails its own validation ends with exit 3, names the first error on stderr, prints nothing on stdout and is kept as report.invalid.json", async (t) => {
  const { r, out } = await invalidRun(t);

  assert.equal(r.code, 3);
  assert.equal(r.stdout, "");
  assert.match(
    r.stderr,
    /js-prueffactory: the Report failed its own validation \(kept as .*report\.invalid\.json\):\n {2}\/run\/docker\/cpus: /,
  );
  assert.deepEqual(readdirSync(out), ["report.invalid.json"]);
  const kept = JSON.parse(
    readFileSync(join(out, "report.invalid.json"), "utf8"),
  ) as { run: { docker: { cpus: number }; exit_code: number } };
  assert.equal(kept.run.docker.cpus, -1);
  assert.equal(existsSync(join(out, "report.json")), false);
  assert.equal(existsSync(join(out, "report.md")), false);
  // Nothing of the Run is left, the rejected Report included.
  r.docker.assertNothingLeft();
  assert.deepEqual(readdirSync(r.tmp), [], "the Snapshot copy is left");
});

test("with --format json the rejected Report does not go to stdout either", async (t) => {
  const { r, out } = await invalidRun(t, "json");

  assert.equal(r.code, 3);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /the Report failed its own validation/);
  assert.deepEqual(readdirSync(out), ["report.invalid.json"]);
  assert.equal(existsSync(join(out, "report.json")), false);
});
