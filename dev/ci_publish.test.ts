// What dev/ci-publish.sh does for the `publish` job of ci.yml, stated from the
// outside: it runs with a stand-in `gh` at the front of PATH that records every
// call, so a test sees which calls change the repository, in which order, and
// which calls never happen. Nothing here talks to GitHub.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../internal/cli/cli.testutil.ts";

const script = join(import.meta.dirname, "ci-publish.sh");
const commit = "0123456789abcdef0123456789abcdef01234567";
const newer = "fedcba9876543210fedcba9876543210fedcba98";

interface Setup {
  /** head is what `main` points at on GitHub; default: the commit under test. */
  head?: string;
  /** stamp is the content of the tarball's package.json besides its name. */
  stamp?: Record<string, unknown>;
  /** release is the state of main-latest: exists (default), missing, broken. */
  release?: "exists" | "missing" | "broken";
  /** assets of the existing release. */
  assets?: string[];
  failUpload?: boolean;
  headFails?: boolean;
  /** corrupt changes a byte of the tarball after SHA256SUMS was written. */
  corrupt?: boolean;
  /** sums replaces the content of SHA256SUMS; it gets the hash of the tarball. */
  sums?: (hash: string) => string;
  dryRun?: boolean;
  env?: Record<string, string>;
}

interface Outcome {
  code: number | null;
  out: string;
  /** calls are the arguments of every `gh` call, one string each, in order. */
  calls: string[];
  /** writes are the calls that change the repository. */
  writes: string[];
  hash: string;
}

const isWrite = (call: string): boolean =>
  /^(release (upload|edit|create|delete-asset)|api --method)/.test(call);

/** publish runs the script on a prepared package folder. */
function publish(t: test.TestContext, setup: Setup = {}): Outcome {
  const dir = tempDir(t);
  const folder = join(dir, "package");
  const stage = join(dir, "stage", "package");
  mkdirSync(folder);
  mkdirSync(stage, { recursive: true });
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify({
      name: "js-prueffactory",
      version: "0.1.0-dev",
      vcsRevision: commit,
      ...setup.stamp,
    }),
  );
  const tarball = join(folder, "js-prueffactory.tgz");
  const tar = spawnSync("tar", [
    "-czf",
    tarball,
    "-C",
    join(dir, "stage"),
    "package",
  ]);
  assert.equal(tar.status, 0, String(tar.stderr));
  const hash = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  writeFileSync(
    join(folder, "SHA256SUMS"),
    setup.sums ? setup.sums(hash) : `${hash}  js-prueffactory.tgz\n`,
  );
  if (setup.corrupt) {
    writeFileSync(tarball, "not the bytes that pack built");
  }

  const bin = join(dir, "bin");
  const log = join(dir, "gh.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      `case "$1" in`,
      `  api)`,
      `    if [ "$2" = "--method" ]; then exit 0; fi`,
      `    if [ -n "$STUB_HEAD_FAILS" ]; then echo "HTTP 502" >&2; exit 1; fi`,
      `    echo "$STUB_HEAD"; exit 0 ;;`,
      `  release)`,
      `    case "$2" in`,
      `      view)`,
      `        case "$4" in`,
      `          --json) printf '%s\\n' "$STUB_ASSETS"; exit 0 ;;`,
      `        esac`,
      `        case "$STUB_RELEASE" in`,
      `          exists) echo "title: Latest main build"; exit 0 ;;`,
      `          missing) echo "release not found" >&2; exit 1 ;;`,
      `          *) echo "HTTP 502: Bad Gateway" >&2; exit 1 ;;`,
      `        esac ;;`,
      `      upload) if [ -n "$STUB_FAIL_UPLOAD" ]; then echo "upload failed" >&2; exit 1; fi; exit 0 ;;`,
      `    esac ;;`,
      `esac`,
      `exit 0`,
      "",
    ].join("\n"),
  );
  chmodSync(gh, 0o755);

  const result = spawnSync("bash", [script, folder], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: dir,
      GITHUB_ACTIONS: "true",
      GH_REPO: "acme/prueffactory-demo",
      EXPECTED_COMMIT: commit,
      STUB_HEAD: setup.head ?? commit,
      STUB_RELEASE: setup.release ?? "exists",
      STUB_ASSETS: (setup.assets ?? ["js-prueffactory.tgz", "SHA256SUMS"]).join(
        "\n",
      ),
      ...(setup.failUpload ? { STUB_FAIL_UPLOAD: "1" } : {}),
      ...(setup.headFails ? { STUB_HEAD_FAILS: "1" } : {}),
      ...(setup.dryRun ? { DRY_RUN: "1" } : {}),
      ...setup.env,
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return {
    code: result.status,
    out: result.stdout + result.stderr,
    calls,
    writes: calls.filter(isWrite),
    hash,
  };
}

const kind = (call: string): string => call.split(" ").slice(0, 2).join(" ");

test("a commit that is the head of main publishes: upload first, then the tag, then the notes", (t) => {
  const r = publish(t);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes.map(kind), [
    "release upload",
    "api --method",
    "release edit",
  ]);
  const [upload, move, notes] = r.writes;
  assert.match(
    upload ?? "",
    /^release upload main-latest .*\/js-prueffactory\.tgz .*\/SHA256SUMS --clobber$/,
  );
  assert.match(
    move ?? "",
    /refs\/tags\/main-latest -f sha=0123456789abcdef0123456789abcdef01234567 -F force=true$/,
  );
  assert.match(
    notes ?? "",
    /Built from 0123456789abcdef0123456789abcdef01234567/,
  );
  assert.ok(
    r.out.includes(r.hash),
    "the log prints the checksum that is published",
  );
});

test("the tarball is not packed again: the script calls no pack", () => {
  assert.doesNotMatch(
    readFileSync(script, "utf8"),
    /dev\/pack|npm pack|pack:tarball/,
  );
});

test("a commit that is no longer the head of main publishes nothing and does not fail", (t) => {
  const r = publish(t, { head: newer });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, []);
  assert.match(r.out, new RegExp(`main is at ${newer}, not at ${commit}`));
  assert.deepEqual(
    r.calls.filter((c) => c.startsWith("release")),
    [],
    "it does not even look at the release",
  );
});

test("a head of main that cannot be read fails and publishes nothing", (t) => {
  const r = publish(t, { headFails: true });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.writes, []);
});

test("a failed upload leaves the tag, the notes and the old assets as they were", (t) => {
  const r = publish(t, { failUpload: true });
  assert.notEqual(r.code, 0, r.out);
  assert.deepEqual(r.writes.map(kind), ["release upload"]);
  assert.ok(
    !r.calls.some((c) => c.includes("refs/tags")),
    "the tag did not move",
  );
});

test("a tarball with the dirty flag fails before any call that changes the repository", (t) => {
  const r = publish(t, { stamp: { vcsDirty: true } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /uncommitted changes \(dirty\)/);
  assert.deepEqual(r.writes, []);
});

test("a tarball stamped with another commit fails before any call that changes the repository", (t) => {
  const r = publish(t, { stamp: { vcsRevision: newer } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`stamped ${newer}, not ${commit}`));
  assert.deepEqual(r.writes, []);
});

test("a tarball without a stamp fails", (t) => {
  const r = publish(t, { stamp: { vcsRevision: undefined } });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(r.writes, []);
});

test("a tarball that does not match SHA256SUMS fails", (t) => {
  const r = publish(t, { corrupt: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /does not match SHA256SUMS/);
  assert.deepEqual(r.writes, []);
});

test("a SHA256SUMS that checks another file, or two files, fails", (t) => {
  for (const sums of [
    (h: string) => `${h}  other.tgz\n`,
    (h: string) => `${h}  js-prueffactory.tgz\n${h}  other.tgz\n`,
    () => "",
  ]) {
    const r = publish(t, { sums });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /exactly one line/);
    assert.deepEqual(r.writes, []);
  }
});

test("the first publish creates the release with both files and moves no tag", (t) => {
  const r = publish(t, { release: "missing" });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes.map(kind), ["release create"]);
  const [create] = r.writes;
  assert.match(
    create ?? "",
    /js-prueffactory\.tgz .*SHA256SUMS --prerelease --latest=false --target 0123456789abcdef0123456789abcdef01234567/,
  );
});

test("a release that cannot be read fails and publishes nothing", (t) => {
  const r = publish(t, { release: "broken" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot read the release main-latest/);
  assert.deepEqual(r.writes, []);
});

test("the Go binaries leave the release after the upload, and no other asset does", (t) => {
  const r = publish(t, {
    assets: [
      "js-prueffactory.tgz",
      "SHA256SUMS",
      "js-prueffactory-linux-amd64",
      "js-prueffactory-darwin-arm64",
    ],
  });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes.map(kind), [
    "release upload",
    "api --method",
    "release edit",
    "release delete-asset",
    "release delete-asset",
  ]);
  assert.deepEqual(
    r.writes.slice(3).map((c) => c.split(" ")[3]),
    ["js-prueffactory-linux-amd64", "js-prueffactory-darwin-arm64"],
  );
});

test("a dry run checks everything and changes nothing", (t) => {
  const r = publish(t, {
    dryRun: true,
    assets: ["js-prueffactory-linux-arm64"],
  });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, []);
  assert.match(r.out, /dry run, would run: gh release upload main-latest/);
  assert.match(
    r.out,
    /dry run, would run: gh release delete-asset main-latest js-prueffactory-linux-arm64/,
  );
  const dirty = publish(t, { dryRun: true, stamp: { vcsDirty: true } });
  assert.equal(dirty.code, 1, "a dry run still refuses a dirty tarball");
});

test("a release commit (a version without -dev) leaves main-latest as it was, and says so", (t) => {
  const r = publish(t, { stamp: { version: "0.2.0" } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, []);
  assert.match(r.out, /::warning title=main-latest is not replaced::/);
  assert.match(r.out, /version 0\.2\.0 .* no -dev suffix/);
  assert.match(r.out, /tag v0\.2\.0/);
  // The checks come first: a release commit with a dirty tarball still fails.
  const dirty = publish(t, { stamp: { version: "0.2.0", vcsDirty: true } });
  assert.equal(dirty.code, 1, dirty.out);
});

test("the script needs the repository, the commit and a folder", (t) => {
  for (const env of [{ GH_REPO: "" }, { EXPECTED_COMMIT: "" }]) {
    const r = publish(t, { env });
    assert.equal(r.code, 2, r.out);
    assert.deepEqual(r.calls, []);
  }
  const none = spawnSync("bash", [script], { encoding: "utf8" });
  assert.equal(none.status, 2);
  assert.ok(existsSync(script));
});

test("a version that is not a plain semantic version is refused before anything is written, and its text is not echoed raw", (t) => {
  for (const version of [
    "0.1.0\n::error::injected",
    "::error::x",
    "../x",
    "0.1.0 ",
    "1.0",
    "v1.0.0",
  ]) {
    const r = publish(t, { stamp: { version } });
    assert.equal(r.code, 1, `${JSON.stringify(version)}: ${r.out}`);
    assert.match(r.out, /is not a semantic version/);
    assert.doesNotMatch(r.out, /^::/m, "no workflow command can be injected");
    assert.doesNotMatch(r.out, /\.\.\/x/, "a path is not echoed");
    assert.deepEqual(r.writes, [], JSON.stringify(version));
  }
});

test("a real run outside GitHub Actions is refused before any call, and a dry run is not", (t) => {
  for (const actions of ["", "false", "1"]) {
    const r = publish(t, { env: { GITHUB_ACTIONS: actions } });
    assert.equal(r.code, 2, `GITHUB_ACTIONS=${actions}: ${r.out}`);
    assert.match(r.out, /GITHUB_ACTIONS/);
    assert.match(r.out, /DRY_RUN=1/);
    assert.deepEqual(r.calls, [], "not even a read");
  }
  const dry = publish(t, { dryRun: true, env: { GITHUB_ACTIONS: "" } });
  assert.equal(dry.code, 0, dry.out);
  assert.deepEqual(dry.writes, []);
});
