// What dev/ci-release.sh does for the `release` job of ci.yml, stated from the
// outside: it runs with a stand-in `gh` at the front of PATH that records every
// call and keeps a copy of the files of `release create`, so a test sees what
// the release would hold, which calls change the repository, and which calls
// never happen. Nothing here talks to GitHub.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../internal/cli/cli.testutil.ts";

const script = join(import.meta.dirname, "ci-release.sh");
const commit = "0123456789abcdef0123456789abcdef01234567";
const other = "fedcba9876543210fedcba9876543210fedcba98";

interface Setup {
  tag?: string;
  /** stamp is the content of the tarball's package.json besides its name. */
  stamp?: Record<string, unknown>;
  /** profile is the line of the packed profile module; undefined: no module. */
  profile?: string | null;
  /** compare is what GitHub says of the commit against main. */
  compare?: "behind" | "identical" | "ahead" | "diverged";
  compareFails?: boolean;
  /** release is the state of the release of the tag: missing (default), exists, broken. */
  release?: "exists" | "missing" | "broken";
  /** tag is where the tag points: the commit (default), another commit, or a tag object that points to the commit (annotated), or to another commit. */
  tagPoints?: "commit" | "other" | "annotated" | "annotated-other" | "nested";
  tagMissing?: boolean;
  failCreate?: boolean;
  corrupt?: boolean;
  sums?: (hash: string) => string;
  dryRun?: boolean;
  env?: Record<string, string>;
}

interface Outcome {
  code: number | null;
  out: string;
  calls: string[];
  writes: string[];
  hash: string;
  /** held maps the name of each file of `release create` to its content. */
  held: Record<string, string>;
}

const isWrite = (call: string): boolean =>
  /^(release (upload|edit|create|delete|delete-asset)|api --method)/.test(call);

function release(t: test.TestContext, setup: Setup = {}): Outcome {
  const dir = tempDir(t);
  const folder = join(dir, "package");
  const stage = join(dir, "stage", "package");
  mkdirSync(folder);
  mkdirSync(join(stage, "internal", "benchmark"), { recursive: true });
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify({
      name: "js-prueffactory",
      version: "0.2.0",
      vcsRevision: commit,
      ...setup.stamp,
    }),
  );
  if (setup.profile !== null) {
    writeFileSync(
      join(stage, "internal", "benchmark", "profile_constants.js"),
      `export const ProfileID = ${JSON.stringify(setup.profile ?? "benchmark-v2-uncalibrated")};\n`,
    );
  }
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
  const held = join(dir, "held");
  mkdirSync(bin);
  mkdirSync(held);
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
      `    case "$2" in`,
      `      */git/ref/tags/*)`,
      `        if [ -n "$STUB_TAG_MISSING" ]; then echo "HTTP 404: Not Found" >&2; exit 1; fi`,
      `        case "$STUB_TAG_POINTS" in`,
      `          commit) echo "commit $STUB_COMMIT" ;;`,
      `          other) echo "commit $STUB_OTHER" ;;`,
      `          *) echo "tag 1111111111111111111111111111111111111111" ;;`,
      `        esac; exit 0 ;;`,
      `      */git/tags/1111111111111111111111111111111111111111)`,
      `        case "$STUB_TAG_POINTS" in`,
      `          annotated) echo "commit $STUB_COMMIT" ;;`,
      `          annotated-other) echo "commit $STUB_OTHER" ;;`,
      `          nested) echo "tag 2222222222222222222222222222222222222222" ;;`,
      `        esac; exit 0 ;;`,
      `      */git/tags/2222222222222222222222222222222222222222)`,
      `        echo "commit $STUB_COMMIT"; exit 0 ;;`,
      `    esac`,
      `    if [ -n "$STUB_COMPARE_FAILS" ]; then echo "HTTP 502" >&2; exit 1; fi`,
      `    echo "$STUB_COMPARE"; exit 0 ;;`,
      `  release)`,
      `    case "$2" in`,
      `      view)`,
      `        case "$STUB_RELEASE" in`,
      `          exists) echo "title: an existing release"; exit 0 ;;`,
      `          missing) echo "release not found" >&2; exit 1 ;;`,
      `          *) echo "HTTP 502: Bad Gateway" >&2; exit 1 ;;`,
      `        esac ;;`,
      `      create)`,
      `        for f in "$@"; do case "$f" in /*) cp "$f" '${held}/' ;; esac; done`,
      `        if [ -n "$STUB_FAIL_CREATE" ]; then echo "create failed" >&2; exit 1; fi`,
      `        exit 0 ;;`,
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
      TAG: setup.tag ?? "v0.2.0",
      STUB_COMPARE: setup.compare ?? "behind",
      STUB_COMMIT: commit,
      STUB_OTHER: other,
      STUB_TAG_POINTS: setup.tagPoints ?? "commit",
      ...(setup.tagMissing ? { STUB_TAG_MISSING: "1" } : {}),
      STUB_RELEASE: setup.release ?? "missing",
      ...(setup.compareFails ? { STUB_COMPARE_FAILS: "1" } : {}),
      ...(setup.failCreate ? { STUB_FAIL_CREATE: "1" } : {}),
      ...(setup.dryRun ? { DRY_RUN: "1" } : {}),
      ...setup.env,
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const files: Record<string, string> = {};
  for (const name of readdirSync(held)) {
    files[name] = readFileSync(join(held, name), "latin1");
  }
  return {
    code: result.status,
    out: result.stdout + result.stderr,
    calls,
    writes: calls.filter(isWrite),
    hash,
    held: files,
  };
}

test("a tag on a commit of main with the matching version creates the prerelease with the versioned tarball and SHA256SUMS", (t) => {
  const r = release(t);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.writes.length, 1);
  const [create] = r.writes;
  assert.match(
    create ?? "",
    /^release create v0\.2\.0 \S+\/js-prueffactory-0\.2\.0\.tgz \S+\/SHA256SUMS /,
  );
  assert.match(create ?? "", / --verify-tag/);
  assert.match(create ?? "", / --prerelease/);
  assert.match(create ?? "", / --latest=false/);
  assert.match(
    create ?? "",
    new RegExp(` --target ${commit}`),
    "the release names the commit that was checked",
  );
  assert.deepEqual(Object.keys(r.held).sort(), [
    "SHA256SUMS",
    "js-prueffactory-0.2.0.tgz",
  ]);
  assert.equal(
    createHash("sha256")
      .update(Buffer.from(r.held["js-prueffactory-0.2.0.tgz"] ?? "", "latin1"))
      .digest("hex"),
    r.hash,
    "the same bytes that pack built",
  );
  assert.equal(
    r.held.SHA256SUMS,
    `${r.hash}  js-prueffactory-0.2.0.tgz\n`,
    "the sums name the file of the release",
  );
});

test("the notes name the commit and the Benchmark profile, and the install command with the versioned name", (t) => {
  const r = release(t);
  assert.equal(r.code, 0, r.out);
  const [create] = r.writes;
  assert.match(create ?? "", new RegExp(`built from ${commit}`));
  assert.match(create ?? "", /Benchmark profile benchmark-v2-uncalibrated/);
  assert.match(
    create ?? "",
    /releases\/download\/v0\.2\.0\/js-prueffactory-0\.2\.0\.tgz/,
  );
  assert.match(create ?? "", /advisory database/);
});

test("a calibrated profile makes a release that is not marked as a prerelease", (t) => {
  const r = release(t, { profile: "benchmark-v3" });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.writes[0] ?? "", /--prerelease/);
  assert.match(r.writes[0] ?? "", /Benchmark profile benchmark-v3/);
});

test("a tag that differs from v plus the version in package.json fails before anything is created", (t) => {
  for (const tag of ["v0.2.1", "0.2.0", "v0.2.0-rc.1", "release-0.2.0"]) {
    const r = release(t, { tag });
    assert.equal(r.code, 1, `${tag}: ${r.out}`);
    assert.match(r.out, /v0\.2\.0/, tag);
    assert.deepEqual(r.writes, [], tag);
  }
});

test("a version with the suffix -dev is never released, even under a matching tag", (t) => {
  const r = release(t, { tag: "v0.3.0-dev", stamp: { version: "0.3.0-dev" } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /-dev/);
  assert.deepEqual(r.writes, []);
});

test("a commit that is not an ancestor of main fails before anything is created", (t) => {
  for (const compare of ["ahead", "diverged"] as const) {
    const r = release(t, { compare });
    assert.equal(r.code, 1, `${compare}: ${r.out}`);
    assert.match(r.out, new RegExp(`${commit} is not on main`));
    assert.deepEqual(r.writes, []);
  }
  const unreadable = release(t, { compareFails: true });
  assert.equal(unreadable.code, 1, unreadable.out);
  assert.deepEqual(unreadable.writes, []);
});

test("the head of main itself and an older commit of main both pass", (t) => {
  for (const compare of ["identical", "behind"] as const) {
    const r = release(t, { compare });
    assert.equal(r.code, 0, `${compare}: ${r.out}`);
  }
});

test("a dirty tarball fails before anything is created", (t) => {
  const r = release(t, { stamp: { vcsDirty: true } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /uncommitted changes \(dirty\)/);
  assert.deepEqual(r.writes, []);
});

test("a tarball stamped with another commit, or not matching SHA256SUMS, fails before anything is created", (t) => {
  const stamped = release(t, { stamp: { vcsRevision: other } });
  assert.equal(stamped.code, 1, stamped.out);
  assert.match(stamped.out, new RegExp(`stamped ${other}, not ${commit}`));
  assert.deepEqual(stamped.writes, []);
  const corrupt = release(t, { corrupt: true });
  assert.equal(corrupt.code, 1, corrupt.out);
  assert.match(corrupt.out, /does not match SHA256SUMS/);
  assert.deepEqual(corrupt.writes, []);
  const sums = release(t, { sums: (h) => `${h}  other.tgz\n` });
  assert.equal(sums.code, 1, sums.out);
  assert.deepEqual(sums.writes, []);
});

test("a tag whose release exists fails, and nothing is replaced, added or deleted", (t) => {
  const r = release(t, { release: "exists" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /release v0\.2\.0 already exists/);
  assert.deepEqual(r.writes, []);
});

test("a release that cannot be read fails and creates nothing", (t) => {
  const r = release(t, { release: "broken" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot read the release v0\.2\.0/);
  assert.deepEqual(r.writes, []);
});

test("a packed package without the profile module fails before anything is created", (t) => {
  const r = release(t, { profile: null });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Benchmark profile/);
  assert.deepEqual(r.writes, []);
});

test("a tag that moved to another commit after the checks fails before anything is created", (t) => {
  for (const tagPoints of ["other", "annotated-other"] as const) {
    const r = release(t, { tagPoints });
    assert.equal(r.code, 1, `${tagPoints}: ${r.out}`);
    assert.match(
      r.out,
      new RegExp(`v0\\.2\\.0 points to ${other}, not ${commit}`),
    );
    assert.deepEqual(r.writes, [], tagPoints);
  }
});

test("an annotated tag is peeled to its commit, also through another tag", (t) => {
  for (const tagPoints of ["annotated", "nested"] as const) {
    const r = release(t, { tagPoints });
    assert.equal(r.code, 0, `${tagPoints}: ${r.out}`);
    assert.equal(r.writes.length, 1, tagPoints);
    assert.match(r.writes[0] ?? "", new RegExp(` --target ${commit}`));
  }
});

test("a tag that cannot be read fails before anything is created", (t) => {
  const r = release(t, { tagMissing: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot read the tag v0\.2\.0/);
  assert.deepEqual(r.writes, []);
});

test("a failed create leaves no second attempt: no upload, no edit, no delete", (t) => {
  const r = release(t, { failCreate: true });
  assert.notEqual(r.code, 0, r.out);
  assert.equal(r.writes.length, 1);
});

test("no step replaces or deletes an asset of a release, and the script never packs", () => {
  const text = readFileSync(script, "utf8");
  assert.doesNotMatch(text, /--clobber/);
  assert.doesNotMatch(text, /release (upload|delete|delete-asset|edit)/);
  assert.doesNotMatch(text, /--method|git\/refs/);
  assert.doesNotMatch(text, /dev\/pack|npm pack|pack:tarball/);
});

test("a dry run checks everything and changes nothing", (t) => {
  const r = release(t, { dryRun: true });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, []);
  assert.match(r.out, /dry run, would run: gh release create v0\.2\.0/);
  const bad = release(t, { dryRun: true, compare: "diverged" });
  assert.equal(
    bad.code,
    1,
    "a dry run still refuses a commit that is not on main",
  );
});

test("the script needs the repository, the commit, the tag and a folder", (t) => {
  for (const env of [{ GH_REPO: "" }, { EXPECTED_COMMIT: "" }, { TAG: "" }]) {
    const r = release(t, { env });
    assert.equal(r.code, 2, r.out);
    assert.deepEqual(r.calls, []);
  }
  const none = spawnSync("bash", [script], { encoding: "utf8" });
  assert.equal(none.status, 2);
  assert.ok(existsSync(script));
});

test("a version that is not a plain semantic version is refused before anything is written, even under a tag that matches it", (t) => {
  for (const version of [
    "0.2.0\n::error::injected",
    "::error::x",
    "../x",
    "0.2.0 ",
    "2.0",
  ]) {
    const r = release(t, { tag: `v${version}`, stamp: { version } });
    assert.equal(r.code, 1, `${JSON.stringify(version)}: ${r.out}`);
    assert.match(r.out, /is not a semantic version/);
    assert.doesNotMatch(r.out, /^::/m, "no workflow command can be injected");
    assert.deepEqual(r.writes, [], JSON.stringify(version));
  }
});

test("a real run outside GitHub Actions is refused before any call, and a dry run is not", (t) => {
  for (const actions of ["", "false", "1"]) {
    const r = release(t, { env: { GITHUB_ACTIONS: actions } });
    assert.equal(r.code, 2, `GITHUB_ACTIONS=${actions}: ${r.out}`);
    assert.match(r.out, /GITHUB_ACTIONS/);
    assert.match(r.out, /DRY_RUN=1/);
    assert.deepEqual(r.calls, [], "not even a read");
  }
  const dry = release(t, { dryRun: true, env: { GITHUB_ACTIONS: "" } });
  assert.equal(dry.code, 0, dry.out);
  assert.deepEqual(dry.writes, []);
});
