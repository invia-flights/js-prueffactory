// The Checks that read every file of the project (quality.size and
// quality.suppressions) watch the Run's signal: a project of many files does
// not hold an interrupt or the end of the Budget until the last file is read.
import assert from "node:assert/strict";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { impl, writeTree } from "./checks.testutil.ts";
import { Input } from "./input.ts";

function manyFiles(count: number): Record<string, string> {
  const tree: Record<string, string> = {
    "package.json": '{"name":"many","version":"1.0.0"}',
  };
  for (let i = 0; i < count; i++) {
    tree[`src/f${String(i)}.js`] = "// eslint-disable-line\nexport {};\n";
  }
  return tree;
}

function inputIn(dir: string): Input {
  const proj = discover(dir);
  const context = proj.contexts[0];
  assert.ok(context);
  return new Input({
    project: proj,
    context,
    originalPath: "/original",
    snapshotDir: dir,
  });
}

for (const id of ["quality.size", "quality.suppressions"]) {
  test(`${id} on a project of many files ends with the context error within a second of a signal that is aborted already`, async (t) => {
    const dir = writeTree(t, manyFiles(3000));
    const controller = new AbortController();
    controller.abort();

    const start = performance.now();
    await assert.rejects(
      impl(id).run(controller.signal, inputIn(dir)),
      /context canceled/,
    );

    assert.ok(performance.now() - start < 1000);
  });

  test(`${id} on a project of many files still completes when the signal stays quiet`, async (t) => {
    const dir = writeTree(t, manyFiles(300));

    const res = await impl(id).run(new AbortController().signal, inputIn(dir));

    assert.equal(res.status, "completed");
  });
}
