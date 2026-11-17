#!/usr/bin/env bash
# Publishes the tarball of the `pack` job for the `publish` job of
# .github/workflows/ci.yml: it replaces the assets of the prerelease
# main-latest and moves its tag to the commit under test. The job runs it only
# for a push to main and only after every other job of ci.yml passed; the
# script re-checks what it can know on its own.
#
# Usage: dev/ci-publish.sh <package-folder>
#   <package-folder> holds js-prueffactory.tgz and SHA256SUMS, the artifact
#   `package-tarball` of the `pack` job, downloaded and not changed.
#
# Environment:
#   GH_REPO         owner/name of the repository (required)
#   EXPECTED_COMMIT the commit under test (required)
#   GH_TOKEN        the token of `gh` (the job sets it; contents: write)
#   BRANCH          the branch whose head must be the commit (default: main)
#   TAG             the release and its tag (default: main-latest)
#   GITHUB_ACTIONS  true in a job of GitHub Actions (GitHub sets it). Required
#                   unless DRY_RUN is set, so that a local run cannot write
#   DRY_RUN=1       read what is needed, check everything, print each `gh`
#                   call that would write instead of making it
#
# The order, and what each step leaves behind when it fails:
#   1. The commit is no longer the head of the branch: say so and exit 0, so
#      the older run publishes nothing and does not fail. Nothing changed.
#   2. The tarball does not match SHA256SUMS, is not stamped with the commit
#      under test or carries the dirty flag: exit 1. Nothing changed. A
#      version without the suffix -dev is a release commit: exit 0 with a
#      warning and nothing published (dev/ci-release.sh publishes its build,
#      for the tag).
#   3. The assets are uploaded (replacing the old ones). A failed upload exits
#      1 with the tag and the old assets as they were.
#   4. The tag moves to the commit.
#   5. The notes are edited.
#   6. The Go binaries of the builds before the TypeScript cutover are removed
#      from the release (until they are gone).
# The first publish, when the release does not exist yet, creates it with the
# assets in one call; there is no old tag or asset to keep.
# Exit 2 is a usage error.

set -euo pipefail

TARBALL_NAME=js-prueffactory.tgz

fail() {
	echo "ci-publish: $*" >&2
	exit 1
}

log() {
	echo "ci-publish: $*"
}

if [ "$#" -ne 1 ]; then
	echo "usage: dev/ci-publish.sh <package-folder>" >&2
	exit 2
fi
folder="$1"
[ -d "$folder" ] || { echo "ci-publish: $folder is not a folder" >&2; exit 2; }
[ -n "${GH_REPO:-}" ] || { echo "ci-publish: GH_REPO is not set" >&2; exit 2; }
[ -n "${EXPECTED_COMMIT:-}" ] || { echo "ci-publish: EXPECTED_COMMIT is not set" >&2; exit 2; }
branch="${BRANCH:-main}"
tag="${TAG:-main-latest}"
dry_run="${DRY_RUN:-}"
# A run that writes belongs to GitHub Actions: a maintainer with a logged-in
# `gh` must not publish from a laptop by accident. GitHub sets GITHUB_ACTIONS.
if [ -z "$dry_run" ] && [ "${GITHUB_ACTIONS:-}" != true ]; then
	echo "ci-publish: this script writes to the repository and runs only in GitHub Actions (GITHUB_ACTIONS=true); to check a package folder on your machine, set DRY_RUN=1" >&2
	exit 2
fi
for tool in gh node tar; do
	command -v "$tool" >/dev/null 2>&1 || { echo "ci-publish: $tool not found" >&2; exit 2; }
done

# write runs a `gh` call that changes the repository, or only says that it
# would.
write() {
	if [ -n "$dry_run" ]; then
		echo "ci-publish: dry run, would run: gh $*"
	else
		gh "$@"
	fi
}

# 1. Still the head of the branch?
head_sha="$(gh api "repos/$GH_REPO/commits/$branch" --jq .sha)" || fail "cannot read the head of $branch"
if [ "$head_sha" != "$EXPECTED_COMMIT" ]; then
	log "$branch is at $head_sha, not at $EXPECTED_COMMIT: a newer commit publishes its own build, so nothing is published for $EXPECTED_COMMIT"
	exit 0
fi

# 2. The bytes are the ones `pack` built, from this commit, from a clean tree.
# shellcheck source=dev/ci-package-lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/ci-package-lib.sh"
check_package "$folder" "$EXPECTED_COMMIT"
sums="$folder/SHA256SUMS"
tarball="$folder/$TARBALL_NAME"
# main carries the next version with the suffix -dev, so the version alone
# tells a build of main from a versioned build. The commit that sets the
# version without the suffix is a release commit: its build belongs to the tag
# (the `release` job), and main-latest keeps the build before it. The
# annotation makes a forgotten "next -dev version" visible on every later push.
case "$package_version" in
*-dev) ;;
*)
	echo "::warning title=main-latest is not replaced::version $package_version of $EXPECTED_COMMIT has no -dev suffix: it is a release commit, and its build belongs to the tag v$package_version. If this is not a release, set the version back to the next -dev version."
	log "version $package_version has no -dev suffix: nothing is published as $tag for $EXPECTED_COMMIT"
	exit 0
	;;
esac
log "publishing $(cat "$sums") for $EXPECTED_COMMIT"

notes="Built from $EXPECTED_COMMIT, the latest commit on $branch that passed every job of the ci workflow. Replaced on every push to $branch that passes. Install with: npm install --global https://github.com/$GH_REPO/releases/download/$tag/$TARBALL_NAME"

# 3 to 5. Upload first, then the tag, then the notes.
existed=
if release_state="$(gh release view "$tag" 2>&1)"; then
	existed=1
	write release upload "$tag" "$tarball" "$sums" --clobber
	write api --method PATCH "repos/$GH_REPO/git/refs/tags/$tag" -f "sha=$EXPECTED_COMMIT" -F force=true >/dev/null
	write release edit "$tag" --notes "$notes"
elif printf '%s' "$release_state" | grep -q 'release not found'; then
	write release create "$tag" "$tarball" "$sums" --prerelease --latest=false --target "$EXPECTED_COMMIT" \
		--title "Latest $branch build" --notes "$notes"
else
	fail "cannot read the release $tag: $release_state"
fi

# 6. The Go binaries of the builds before the TypeScript cutover. They go after
# the upload, so a failed upload leaves the release as it was. A release that
# this run created has none.
if [ -n "$existed" ]; then
	assets="$(gh release view "$tag" --json assets --jq '.assets[].name')" || fail "cannot list the assets of $tag"
	for asset in js-prueffactory-linux-amd64 js-prueffactory-linux-arm64 js-prueffactory-darwin-arm64; do
		if printf '%s\n' "$assets" | grep -qx "$asset"; then
			write release delete-asset "$tag" "$asset" --yes
		fi
	done
fi
log "done: $tag is at $EXPECTED_COMMIT"
