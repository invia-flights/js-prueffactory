import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";
import {
  isEnvFileName,
  MaxEnvFileBytes,
  MaxEnvFiles,
  snapshotEnvFiles,
} from "./envfiles.ts";

// Which env files of a Snapshot are read (spec 21, finding S8).

const noPace = { next: () => Promise.resolve() };

function snapshot(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t, "redact-envfiles-");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

test("an env file is named .env, .env.<anything> or <anything>.env", () => {
  for (const name of [
    ".env",
    ".env.production",
    ".env.local",
    ".env.",
    "deploy.env",
    "a.b.env",
    "production.env",
  ]) {
    assert.ok(isEnvFileName(name), name);
  }
  for (const name of [
    "env",
    ".envrc",
    "env.txt",
    "dotenv",
    ".environment",
    "x.env.bak",
    "README.md",
  ]) {
    assert.ok(!isEnvFileName(name), name);
  }
});

test("every env file at any depth is read, except under node_modules and .git", async (t) => {
  const dir = snapshot(t, {
    ".env": "A_TOKEN=one\n",
    ".env.production": "B_TOKEN=two\n",
    "deploy.env": "C_TOKEN=three\n",
    "packages/api/.env": "D_TOKEN=four\n",
    "packages/api/src/deep/.env.local": "E_TOKEN=five\n",
    "node_modules/dep/.env": "NO_TOKEN=x\n",
    "packages/api/node_modules/dep/.env": "NO_TOKEN=x\n",
    ".git/hooks/x.env": "NO_TOKEN=x\n",
    "README.md": "not an env file\n",
    "src/envrc": "not an env file\n",
  });
  const got = await snapshotEnvFiles(dir, noPace);
  assert.equal(got.notRead, 0);
  assert.deepEqual(got.files.map((f) => f.path).sort(), [
    ".env",
    ".env.production",
    "deploy.env",
    "packages/api/.env",
    "packages/api/src/deep/.env.local",
  ]);
  const byPath = new Map(got.files.map((f) => [f.path, f.env]));
  assert.equal(byPath.get("packages/api/.env")?.get("D_TOKEN"), "four");
});

test("a link is not followed", async (t) => {
  const outside = snapshot(t, { "elsewhere/.env": "X_TOKEN=out\n" });
  const dir = snapshot(t, { ".env": "A_TOKEN=one\n" });
  symlinkSync(join(outside, "elsewhere"), join(dir, "linked-dir"));
  symlinkSync(join(outside, "elsewhere/.env"), join(dir, "linked.env"));
  const got = await snapshotEnvFiles(dir, noPace);
  assert.deepEqual(
    got.files.map((f) => f.path),
    [".env"],
  );
  assert.equal(got.notRead, 0);
});

test("the files beyond the first 200 are counted and not read", async (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i <= MaxEnvFiles; i++) {
    files[`e${String(i).padStart(3, "0")}.env`] = "SOME_TOKEN=value\n";
  }
  const got = await snapshotEnvFiles(snapshot(t, files), noPace);
  assert.equal(got.files.length, MaxEnvFiles);
  assert.equal(got.notRead, 1);
  assert.equal(got.files[0]?.path, "e000.env");
  assert.equal(got.files[MaxEnvFiles - 1]?.path, "e199.env");
});

test("a file above 1 MiB is counted and takes no place of the 200", async (t) => {
  const got = await snapshotEnvFiles(
    snapshot(t, {
      "big.env": "BIG_TOKEN=x\n#" + "x".repeat(MaxEnvFileBytes),
      "limit.env": "A_TOKEN=x\n#" + "x".repeat(MaxEnvFileBytes - 11),
      "small.env": "SMALL_TOKEN=x\n",
    }),
    noPace,
  );
  assert.deepEqual(got.files.map((f) => f.path).sort(), [
    "limit.env",
    "small.env",
  ]);
  assert.equal(got.notRead, 1);
});

test("the walk waits for the pace between entries and ends when it throws", async (t) => {
  const dir = snapshot(t, { "a.env": "A_TOKEN=x\n", "b.env": "B_TOKEN=x\n" });
  let turns = 0;
  await assert.rejects(
    snapshotEnvFiles(dir, {
      next: () => {
        turns++;
        return turns > 1
          ? Promise.reject(new Error("ended"))
          : Promise.resolve();
      },
    }),
    /ended/,
  );
});
