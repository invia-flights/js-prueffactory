// Seam A without Docker: a project that keeps a nested repository (a test
// fixture) or a submodule has the same packages and Checks as the project
// without it (spec 22, ticket 11, finding E11). The Snapshot leaves out every
// `.git` folder and file at any depth (internal/snapshot/snapshot.test.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

test("list-checks shows the same packages and Checks with a nested .git folder and a .git file", async (t) => {
  const plain = {
    "package.json": '{"name":"demo","scripts":{"test":"mocha"}}',
    "test/a.test.js": "it('a', () => {});\n",
  };
  const without = await listChecksJSON(
    t,
    projectWith(t, plain),
    "--format",
    "json",
  );
  const nested = await listChecksJSON(
    t,
    projectWith(t, {
      ...plain,
      "fixtures/repo/.git/HEAD": "ref: refs/heads/main\n",
      "fixtures/repo/.git/hooks/package.json": '{"name":"inside-git"}',
      "vendor/sub/.git": "gitdir: ../../.git/modules/sub\n",
    }),
    "--format",
    "json",
  );

  assert.deepEqual(nested, without);
});

test("a Run counts no file below a nested .git in the Inventory, and the unchanged-check finds no difference", async (t) => {
  const line = "// line\n";
  const dir = projectWith(t, {
    "package.json": '{"name":"demo"}\n',
    "src/a.js": line.repeat(3),
    "fixtures/repo/.git/hooks/pre-commit.js": line.repeat(40),
    "vendor/sub/.git": "gitdir: ../../.git/modules/sub\n",
    "vendor/sub/lib.js": line.repeat(5),
  });

  const r = await standInRun(t, ["test", "--only", "quality.size", dir]);

  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as {
    source: { file_count: number };
    limitations: { code: string }[];
    inventory: { size: { group: string; name: string; lines: number }[] };
  };
  // package.json (1 line), src/a.js (3), vendor/sub/lib.js (5); the 40 lines
  // below fixtures/repo/.git and the .git file are not counted.
  const source = doc.inventory.size.find(
    (x) => x.group === "file_class" && x.name === "source",
  );
  assert.equal(source?.lines, 1 + 3 + 5);
  assert.equal(doc.source.file_count, 3);
  assert.ok(
    !doc.limitations.some((l) => l.code === "original_changed"),
    "the Original reads as changed",
  );
});
