// The version in package.json says what kind of build a tarball is: a version
// with the suffix -dev is a build of main (main-latest), a version without it is
// a versioned build (a release cut from a tag). So package.json carries the
// suffix everywhere except on a release commit.
//
// A fast test cannot tell a release commit from a mistake by looking at the
// commit: the pull request that sets the version without the suffix and the
// commit that it creates on main look like any other. What the test can know is
// the context it runs in, so it is strict wherever the context is not a release
// context, and accepts a version without the suffix only
//   - on a tag v<version> (the release run),
//   - on a pull request or a local branch named release/v<version> (the pull
//     request that cuts the release), and
//   - on main, where the commit that the release pull request created cannot be
//     told from a mistaken one. That case is held by the publish job instead:
//     dev/ci-publish.sh publishes nothing and warns for a version without
//     -dev, so a mistake never replaces main-latest as a release-looking
//     build, and dev/ci-release.sh refuses a version with -dev (ci_publish.test.ts
//     and ci_release.test.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

interface Context {
  /** tag is the pushed tag of a tag run, or "". */
  tag: string;
  /** branch is the branch (or the head branch of a pull request), or "". */
  branch: string;
}

/** contextOf reads where the test runs from a CI environment and a local branch. */
function contextOf(
  env: Record<string, string | undefined>,
  local: string,
): Context {
  const ref = env.GITHUB_REF ?? "";
  if (ref.startsWith("refs/tags/")) {
    return { tag: ref.slice("refs/tags/".length), branch: "" };
  }
  const head = env.GITHUB_HEAD_REF ?? "";
  if (head !== "") return { tag: "", branch: head };
  if (ref.startsWith("refs/heads/")) {
    return { tag: "", branch: ref.slice("refs/heads/".length) };
  }
  return { tag: "", branch: local };
}

/** versionProblem is why version may not be in package.json here, or "" when it may. */
function versionProblem(version: string, context: Context): string {
  if (/^\d+\.\d+\.\d+-dev$/.test(version)) return "";
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return `${version} is neither <major>.<minor>.<patch>-dev nor <major>.<minor>.<patch>`;
  }
  if (
    context.tag === `v${version}` ||
    context.branch === `release/v${version}` ||
    context.branch === "main"
  ) {
    return "";
  }
  return `${version} lacks the suffix -dev: only a release commit (a tag v${version}, a branch release/v${version} or main) carries a version without it`;
}

function localBranch(): string {
  try {
    return execFileSync("git", ["-C", root, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

test("package.json carries the next version with the suffix -dev, except on a release commit", () => {
  const manifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as { version: string };
  const context = contextOf(process.env, localBranch());
  assert.equal(
    versionProblem(manifest.version, context),
    "",
    `package.json says ${manifest.version} in ${JSON.stringify(context)}`,
  );
});

test("a version without -dev is a mistake on a feature branch and a pull request, and fine on a release context", () => {
  const feature = contextOf({}, "ticket/24-09-versioned-builds");
  assert.match(versionProblem("0.2.0", feature), /lacks the suffix -dev/);
  const pull = contextOf(
    { GITHUB_REF: "refs/pull/12/merge", GITHUB_HEAD_REF: "fix/typo" },
    "",
  );
  assert.match(versionProblem("0.2.0", pull), /lacks the suffix -dev/);
  const detached = contextOf({}, "");
  assert.match(versionProblem("0.2.0", detached), /lacks the suffix -dev/);

  const release = contextOf(
    { GITHUB_REF: "refs/pull/13/merge", GITHUB_HEAD_REF: "release/v0.2.0" },
    "",
  );
  assert.equal(versionProblem("0.2.0", release), "");
  const tag = contextOf({ GITHUB_REF: "refs/tags/v0.2.0" }, "");
  assert.equal(versionProblem("0.2.0", tag), "");
  const main = contextOf({ GITHUB_REF: "refs/heads/main" }, "");
  assert.equal(versionProblem("0.2.0", main), "");
});

test("the release branch and the tag must name the version that package.json has", () => {
  const wrongBranch = contextOf({}, "release/v0.3.0");
  assert.match(versionProblem("0.2.0", wrongBranch), /lacks the suffix -dev/);
  const wrongTag = contextOf({ GITHUB_REF: "refs/tags/v0.3.0" }, "");
  assert.match(versionProblem("0.2.0", wrongTag), /lacks the suffix -dev/);
});

test("a version with -dev is fine everywhere, and anything else is not a version", () => {
  assert.equal(versionProblem("0.2.0-dev", contextOf({}, "any")), "");
  assert.match(versionProblem("0.2", contextOf({}, "main")), /neither/);
  assert.match(versionProblem("0.2.0-rc.1", contextOf({}, "main")), /neither/);
  assert.match(versionProblem("0.2.0-DEV", contextOf({}, "main")), /neither/);
});
