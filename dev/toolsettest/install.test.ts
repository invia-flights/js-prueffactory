// The install behind `npm run test:toolset`: the toolset's lockfile goes into a
// folder of its own, once per lockfile.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../../internal/testkit/fs.testutil.ts";
import { ensureToolsetInstall } from "./install.ts";

const manifest = Buffer.from('{"name":"tools","dependencies":{}}\n');
const lockfile = Buffer.from('{"lockfileVersion":3}\n');

/** fakeNpm stands in for `npm ci`: it records its folder and makes node_modules. */
function fakeNpm(calls: string[]): (folder: string) => void {
  return (folder) => {
    calls.push(folder);
    // npm ci reads the two files it was given.
    assert.equal(readFileSync(join(folder, "package.json")).length > 0, true);
    assert.equal(
      readFileSync(join(folder, "package-lock.json")).length > 0,
      true,
    );
    mkdirSync(join(folder, "node_modules", "eslint"), { recursive: true });
  };
}

test("a fresh folder gets the manifest and the lockfile and an install", (t) => {
  const folder = join(tempDir(t), "toolset-install");
  const calls: string[] = [];

  const outcome = ensureToolsetInstall({
    folder,
    manifest,
    lockfile,
    npmCI: fakeNpm(calls),
  });

  assert.equal(outcome, "installed");
  assert.deepEqual(calls, [folder]);
  assert.deepEqual(readFileSync(join(folder, "package-lock.json")), lockfile);
  assert.deepEqual(readFileSync(join(folder, "package.json")), manifest);
});

test("a second call with the same lockfile reuses the install", (t) => {
  const folder = join(tempDir(t), "toolset-install");
  const calls: string[] = [];
  ensureToolsetInstall({ folder, manifest, lockfile, npmCI: fakeNpm(calls) });

  const outcome = ensureToolsetInstall({
    folder,
    manifest,
    lockfile,
    npmCI: fakeNpm(calls),
  });

  assert.equal(outcome, "reused");
  assert.equal(calls.length, 1, "npm ci ran once");
});

test("a changed lockfile installs again into a clean node_modules", (t) => {
  const folder = join(tempDir(t), "toolset-install");
  const calls: string[] = [];
  ensureToolsetInstall({ folder, manifest, lockfile, npmCI: fakeNpm(calls) });
  writeFileSync(join(folder, "node_modules", "stale"), "left by the old lock");

  const outcome = ensureToolsetInstall({
    folder,
    manifest,
    lockfile: Buffer.from('{"lockfileVersion":3,"packages":{}}\n'),
    npmCI: fakeNpm(calls),
  });

  assert.equal(outcome, "installed");
  assert.equal(calls.length, 2);
  assert.equal(existsSync(join(folder, "node_modules", "stale")), false);
});

test("a changed manifest installs again too", (t) => {
  const folder = join(tempDir(t), "toolset-install");
  const calls: string[] = [];
  ensureToolsetInstall({ folder, manifest, lockfile, npmCI: fakeNpm(calls) });

  const outcome = ensureToolsetInstall({
    folder,
    manifest: Buffer.from('{"name":"tools","dependencies":{"x":"1.0.0"}}\n'),
    lockfile,
    npmCI: fakeNpm(calls),
  });

  assert.equal(outcome, "installed");
});

test("a failed install is not remembered: the next call installs again", (t) => {
  const folder = join(tempDir(t), "toolset-install");
  const calls: string[] = [];
  assert.throws(() => {
    ensureToolsetInstall({
      folder,
      manifest,
      lockfile,
      npmCI: (f) => {
        calls.push(f);
        mkdirSync(join(f, "node_modules"), { recursive: true });
        throw new Error("npm ci exited with 1");
      },
    });
  }, /npm ci exited with 1/);

  const outcome = ensureToolsetInstall({
    folder,
    manifest,
    lockfile,
    npmCI: fakeNpm(calls),
  });

  assert.equal(outcome, "installed");
  assert.equal(calls.length, 2);
});

test("a node_modules that somebody deleted is installed again", (t) => {
  const folder = join(tempDir(t), "toolset-install");
  const calls: string[] = [];
  ensureToolsetInstall({ folder, manifest, lockfile, npmCI: fakeNpm(calls) });
  rmSync(join(folder, "node_modules"), { recursive: true });

  const outcome = ensureToolsetInstall({
    folder,
    manifest,
    lockfile,
    npmCI: fakeNpm(calls),
  });

  assert.equal(outcome, "installed");
});
