import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { LineHook } from "./realrun.testutil.ts";
import { main } from "./cli.ts";

const project = join(
  import.meta.dirname,
  "..",
  "..",
  "testdata",
  "projects",
  "typed-js-handlers",
);

// copyAs copies the test project into a folder with the given name.
function copyAs(t: Parameters<typeof tempDir>[0], name: string): string {
  const dst = join(tempDir(t), name);
  cpSync(project, dst, { recursive: true, verbatimSymlinks: true });
  return dst;
}

// Docker's rule for the name of a container, a network and a volume.
const dockerName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

test(
  "a Run on a project in a folder with a 240-letter name completes and keeps the run ID short",
  { timeout: 300_000 },
  async (t) => {
    const dir = copyAs(t, "a".repeat(240));

    const r = await standInRun(t, ["benchmark", dir]);

    assert.equal(r.code, 0, r.stderr);
    assert.ok(
      r.runID.length <= 62,
      `run ID of ${String(r.runID.length)} characters`,
    );
    assert.equal(r.report.run.id, r.runID);
    assert.equal(basename(r.reportDir), r.runID);
    const made = r.docker.created();
    const names = [...made.containers, ...made.networks, ...made.volumes];
    assert.ok(made.containers.length > 10);
    const own = names.filter((n) => n.includes(r.runID));
    assert.ok(own.length > 10, "few resources carry the run ID");
    for (const n of own) {
      assert.match(n, dockerName);
    }
    r.docker.assertNothingLeft();
  },
);

test("list-checks on a project in a folder with a 240-letter name exits 0", async (t) => {
  const dir = copyAs(t, "a".repeat(240));
  const out = new LineHook();
  const err = new LineHook();

  const code = await main(
    ["list-checks", dir],
    () => "",
    out,
    err,
    new AbortController().signal,
  );

  assert.equal(code, 0, err.text);
});
