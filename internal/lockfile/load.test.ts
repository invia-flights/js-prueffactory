import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";

import { load } from "./load.ts";
import type { Loaded } from "./load.ts";
import { v3Lock } from "./lockfile.testutil.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";

function writeTree(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t, "lockfile-");
  writeFiles(dir, files);
  return dir;
}

// Ports of internal/lockfile/load_test.go.

test("an npm package with a version 3 lockfile is usable", (t) => {
  const l = load(
    writeTree(t, {
      "package.json": '{"dependencies": {"a": "^1.0.0"}}',
      "package-lock.json": v3Lock,
    }),
  );
  assert.equal(l.unsupported, null);
  assert.notEqual(l.lock, null);
  assert.notEqual(l.manifest, null);
  assert.equal(l.manifestErr, null);
  assert.equal(l.lockErr, null);
  assert.equal(l.lockfileName, "package-lock.json");
});

test("a version 1 lockfile is unsupported with the reason", (t) => {
  const l = load(
    writeTree(t, {
      "package.json": "{}",
      "package-lock.json": '{"lockfileVersion": 1}',
    }),
  );
  assert.equal(l.lock, null);
  assert.equal(l.lockErr, null);
  assert.equal(l.unsupported?.code, "lockfile_version_unsupported");
  assert.notEqual(l.unsupported.reason, "");
});

test("a broken lockfile is an error, not unsupported", (t) => {
  const l = load(
    writeTree(t, {
      "package.json": "{}",
      "package-lock.json": '{"lockfileVersion": 3,',
    }),
  );
  assert.notEqual(l.lockErr, null);
  assert.equal(l.unsupported?.code, "lockfile_invalid");
});

test("without a lockfile there is nothing to read but no error", (t) => {
  const l = load(writeTree(t, { "package.json": "{}" }));
  assert.equal(l.lock, null);
  assert.equal(l.lockErr, null);
  assert.equal(l.unsupported?.code, "no_lockfile");
});

test("other managers and workspaces are unsupported", (t) => {
  const pnpm = load(
    writeTree(t, { "package.json": "{}", "pnpm-lock.yaml": "x" }),
  );
  assert.equal(pnpm.unsupported?.code, "package_manager_unsupported");
  const ws = load(
    writeTree(t, {
      "package.json": '{"workspaces": ["a"]}',
      "package-lock.json": v3Lock,
    }),
  );
  assert.equal(ws.unsupported?.code, "workspaces_unsupported");
});

test("a broken manifest still reads the lockfile", (t) => {
  const l = load(
    writeTree(t, { "package.json": "{", "package-lock.json": v3Lock }),
  );
  assert.notEqual(l.manifestErr, null);
  assert.equal(l.manifest, null);
  assert.notEqual(l.lock, null);
  assert.equal(l.unsupported, null);
});

// What the Go build's Load made of each folder (see recordedFrom); "<dir>"
// stands for the folder in error texts.
interface RecordedLoad {
  name: string;
  files: Record<string, string>;
  got: Record<string, unknown>;
}
const recorded = JSON.parse(
  readFileSync(new URL("testdata/go-oracle.json", import.meta.url), "utf8"),
) as { loads: RecordedLoad[] };

function summary(l: Loaded, dir: string): Record<string, unknown> {
  const strip = (s: string) => s.replaceAll(dir, "<dir>");
  const got: Record<string, unknown> = {
    manager: l.manager,
    source: l.source,
    npmLockfile: l.npmLockfile,
    lockfileName: l.lockfileName,
    hasManifest: l.manifest !== null,
    hasLock: l.lock !== null,
    lockfiles:
      l.lockfiles.length === 0
        ? null
        : l.lockfiles.map((f) => `${f.name}:${f.manager}`),
    managers: l.lockfiles.length === 0 ? null : l.managers(),
  };
  if (l.manifestErr) got.manifestErr = strip(l.manifestErr.message);
  if (l.lockErr) got.lockErr = strip(l.lockErr.message);
  if (l.unsupported) {
    got.unsupported = {
      code: l.unsupported.code,
      reason: strip(l.unsupported.reason),
    };
  }
  return got;
}

// Spec 15 (X12): load reads package.json through the capped reader of
// internal/checks, which looks at the file before it opens it. The text of the
// error for a package.json that is missing or no regular file is that
// reader's, not Go's os.ReadFile's. The test states these values itself and
// compares every other field of each entry with the recorded answer.
const manifestReadErrors: Record<string, string> = {
  "no package.json": "lstat <dir>/package.json: no such file or directory",
  nothing: "lstat <dir>/package.json: no such file or directory",
  "deno lock": "lstat <dir>/package.json: no such file or directory",
  "bun and deno": "lstat <dir>/package.json: no such file or directory",
  "package.json is a folder": "not a regular file",
};

describe("load matches the Go build", () => {
  for (const c of recorded.loads) {
    test(c.name, (t) => {
      const dir = writeTree(t, c.files);
      const got = summary(load(dir), dir);
      const stated = manifestReadErrors[c.name];
      if (stated === undefined) {
        assert.deepEqual(got, c.got);
        return;
      }
      const { manifestErr: gotErr, ...rest } = got;
      const recordedRest = { ...c.got };
      delete recordedRest.manifestErr;
      assert.deepEqual(rest, recordedRest);
      assert.equal(gotErr, stated);
    });
  }
});

test("a lockfile over 16 MiB is not parsed and a package.json over 16 MiB makes the package unsupported", (t) => {
  const big = " ".repeat((16 << 20) + 1);
  const lock = load(
    writeTree(t, { "package.json": "{}", "package-lock.json": v3Lock + big }),
  );
  assert.equal(lock.lock, null);
  assert.equal(lock.lockRaw, null);
  assert.equal(lock.lockErr, null);
  assert.deepEqual(lock.unsupported, {
    code: "lockfile_too_large",
    reason: "the lockfile is larger than 16 MiB",
  });
  const manifest = load(
    writeTree(t, {
      "package.json": `{"x": "${"a".repeat(16 << 20)}"}`,
      "package-lock.json": v3Lock,
    }),
  );
  assert.equal(manifest.manifest, null);
  assert.deepEqual(manifest.unsupported, {
    code: "manifest_too_large",
    reason: "package.json is larger than 16 MiB",
  });
});
