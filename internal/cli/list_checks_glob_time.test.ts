// Seam A without Docker: a glob of many `**` segments, in a test script or
// in `workspaces`, ends list-checks in seconds (spec 15, G4 and X6). One
// matcher serves both, and its time is bounded by pattern length times path
// length.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { call } from "./cli.testutil.ts";
import { projectWith } from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

// Generous against the 2 s that are required: the machine runs other tests at the
// same time, and a backtracking matcher needs far longer than this.
const limitMs = 6_000;

// deepTree is a chain of `depth` folders named a with a JavaScript file in
// every folder and the file zzz.js in the deepest one.
function deepTree(depth: number): Record<string, string> {
  const files: Record<string, string> = {};
  let dir = "";
  for (let i = 0; i < depth; i++) {
    dir += "a/";
    files[dir + "t.js"] = "";
  }
  files[dir + "zzz.js"] = "";
  return files;
}

// doubleStars is "**/a/**/a/…" with n `**` segments, then the last segment.
function doubleStars(n: number, last: string): string {
  return Array.from({ length: n }, () => "**/a").join("/") + "/" + last;
}

async function timedListChecks(
  t: TestContext,
  files: Record<string, string>,
): Promise<{ ms: number; code: number | null; stderr: string }> {
  const dir = projectWith(t, files);
  const start = performance.now();
  const r = await call(noDocker(t), "list-checks", dir, "--format", "json");
  return { ms: performance.now() - start, code: r.code, stderr: r.stderr };
}

for (const n of [12, 14]) {
  test(`list-checks on a test script with ${String(n)} ** segments and a deep matching tree ends in seconds`, async (t) => {
    const r = await timedListChecks(t, {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { test: `mocha ${doubleStars(n, "zzz.js")}` },
      }),
      ...deepTree(24),
    });

    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.ms < limitMs, `${r.ms.toFixed(0)} ms`);
  });
}

test("list-checks on workspaces of 12 ** segments and a package 18 folders deep ends in seconds", async (t) => {
  const deep = Array.from({ length: 18 }, () => "a").join("/");
  const r = await timedListChecks(t, {
    "package.json": JSON.stringify({
      name: "root",
      private: true,
      workspaces: [`${"**/".repeat(12)}other`],
    }),
    [`${deep}/pkg/package.json`]: JSON.stringify({
      name: "deep",
      version: "1.0.0",
    }),
    [`${deep}/pkg/index.js`]: "",
  });

  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.ms < limitMs, `${r.ms.toFixed(0)} ms`);
});
