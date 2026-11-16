#!/usr/bin/env bash
# Creates the release of a versioned build for the `release` job of
# .github/workflows/ci.yml: the release v<version> holds
# js-prueffactory-<version>.tgz and SHA256SUMS, the bytes that the `pack` job
# built for the tagged commit. The job runs it only for a pushed tag `v*` and
# only after every other job of ci.yml passed; the script re-checks what it can
# know on its own. A versioned build never changes: the script creates a release
# and nothing else. It never replaces, deletes or adds an asset of a release,
# never moves a tag and never packs.
#
# Usage: dev/ci-release.sh <package-folder>
#   <package-folder> holds js-prueffactory.tgz and SHA256SUMS, the artifact
#   `package-tarball` of the `pack` job, downloaded and not changed.
#
# Environment:
#   GH_REPO         owner/name of the repository (required)
#   EXPECTED_COMMIT the commit the tag points to (required)
#   TAG             the pushed tag (required), v plus the version in package.json
#   GH_TOKEN        the token of `gh` (the job sets it; contents: write)
#   BRANCH          the branch the commit must be on (default: main)
#   GITHUB_ACTIONS  true in a job of GitHub Actions (GitHub sets it). Required
#                   unless DRY_RUN is set, so that a local run cannot write
#   DRY_RUN=1       read what is needed, check everything, print the `gh` call
#                   that would write instead of making it
#
# Everything is checked before anything is created; each of these exits 1 and
# leaves the repository as it was:
#   1. The commit is not the head of the branch or one of its ancestors.
#   2. The tarball does not match SHA256SUMS, is not stamped with the commit or
#      carries the dirty flag.
#   3. The tag is not v plus the version of the packed package.json, or that
#      version ends in -dev (the version of a build of the branch).
#   4. The release of the tag exists already, or cannot be read.
#   5. The tag does not point to the commit any more (read through the API, an
#      annotated tag peeled to its commit): the job waits for the slowest job
#      of the workflow, and a tag can be moved in that time.
#   6. The packed package does not name its Benchmark profile.
# Then the release is created in one call with both files. The tag exists
# already (the maintainer pushed it), so `gh` verifies it, and --target names
# the checked commit; no call creates or moves a tag. The release is a prerelease while the Benchmark profile is uncalibrated.
# Exit 2 is a usage error.

set -euo pipefail

TARBALL_NAME=js-prueffactory.tgz

fail() {
	echo "ci-release: $*" >&2
	exit 1
}

log() {
	echo "ci-release: $*"
}

if [ "$#" -ne 1 ]; then
	echo "usage: dev/ci-release.sh <package-folder>" >&2
	exit 2
fi
folder="$1"
[ -d "$folder" ] || { echo "ci-release: $folder is not a folder" >&2; exit 2; }
[ -n "${GH_REPO:-}" ] || { echo "ci-release: GH_REPO is not set" >&2; exit 2; }
[ -n "${EXPECTED_COMMIT:-}" ] || { echo "ci-release: EXPECTED_COMMIT is not set" >&2; exit 2; }
[ -n "${TAG:-}" ] || { echo "ci-release: TAG is not set" >&2; exit 2; }
branch="${BRANCH:-main}"
tag="$TAG"
dry_run="${DRY_RUN:-}"
# A run that writes belongs to GitHub Actions: a maintainer with a logged-in
# `gh` must not publish from a laptop by accident. GitHub sets GITHUB_ACTIONS.
if [ -z "$dry_run" ] && [ "${GITHUB_ACTIONS:-}" != true ]; then
	echo "ci-release: this script writes to the repository and runs only in GitHub Actions (GITHUB_ACTIONS=true); to check a package folder on your machine, set DRY_RUN=1" >&2
	exit 2
fi
for tool in gh node tar; do
	command -v "$tool" >/dev/null 2>&1 || { echo "ci-release: $tool not found" >&2; exit 2; }
done

# write runs a `gh` call that changes the repository, or only says that it
# would.
write() {
	if [ -n "$dry_run" ]; then
		echo "ci-release: dry run, would run: gh $*"
	else
		gh "$@"
	fi
}

# 1. Is the commit on the branch? "behind" is an ancestor of the head and
# "identical" is the head; "ahead" and "diverged" are commits that the branch
# does not hold.
relation="$(gh api "repos/$GH_REPO/compare/$branch...$EXPECTED_COMMIT" --jq .status)" || fail "cannot compare $EXPECTED_COMMIT with $branch"
case "$relation" in
behind | identical) ;;
*) fail "$EXPECTED_COMMIT is not on $branch (GitHub says it is $relation of $branch): a release is cut from a commit of $branch" ;;
esac

# 2. The bytes are the ones `pack` built, from this commit, from a clean tree.
# shellcheck source=dev/ci-package-lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/ci-package-lib.sh"
check_package "$folder" "$EXPECTED_COMMIT"
tarball="$folder/$TARBALL_NAME"
sums="$folder/SHA256SUMS"

# 3. The tag is the version of the package, and the version is not a build of
# the branch.
case "$package_version" in
*-dev) fail "the version $package_version of $EXPECTED_COMMIT ends in -dev, the version of a build of $branch: a release is cut from a commit that sets the version without the suffix" ;;
esac
[ "$tag" = "v$package_version" ] || fail "the tag $tag is not v$package_version, the version in package.json of $EXPECTED_COMMIT"

# 4. A release of this tag exists already? Then nothing is added to it.
if release_state="$(gh release view "$tag" 2>&1)"; then
	fail "the release $tag already exists: a versioned build is never replaced, so cut a new version"
elif ! printf '%s' "$release_state" | grep -q 'release not found'; then
	fail "cannot read the release $tag: $release_state"
fi

# 5. The tag still points to the commit that was checked. The job waited for
# every other job, so a tag can have been moved since the push: read where it
# points now, peel an annotated tag (a tag object) down to its commit, and
# require the commit that the checks ran for.
tag_object="$(gh api "repos/$GH_REPO/git/ref/tags/$tag" --jq '.object | .type + " " + .sha' 2>/dev/null)" || tag_object=""
peeled=0
while :; do
	object_type="${tag_object%% *}"
	object_sha="${tag_object#* }"
	case "$object_type" in
	commit) break ;;
	tag)
		peeled=$((peeled + 1))
		[ "$peeled" -le 5 ] || fail "the tag $tag points through more than 5 tag objects: cannot tell the commit it names"
		tag_object="$(gh api "repos/$GH_REPO/git/tags/$object_sha" --jq '.object | .type + " " + .sha' 2>/dev/null)" || fail "cannot read the tag object of $tag"
		;;
	*) fail "cannot read the tag $tag, or it does not point to a commit" ;;
	esac
done
[ "$object_sha" = "$EXPECTED_COMMIT" ] || fail "the tag $tag points to $object_sha, not $EXPECTED_COMMIT: it was moved after the checks, so no release is created"

# 6. The Benchmark profile that the package carries.
profile="$(tar -xzOf "$tarball" package/internal/benchmark/profile_constants.js 2>/dev/null | sed -n 's/.*ProfileID = "\([^"]*\)".*/\1/p' | head -n 1)" || true
[ -n "$profile" ] || fail "cannot read the Benchmark profile from $tarball"

# The release holds the tarball under a name with the version. SHA256SUMS of
# `pack` names js-prueffactory.tgz and was checked above, so the release's own
# file is written from the checked checksum: the same bytes, the new name.
asset="js-prueffactory-$package_version.tgz"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp "$tarball" "$stage/$asset"
printf '%s  %s\n' "$(cut -d ' ' -f 1 "$sums")" "$asset" >"$stage/SHA256SUMS"
if command -v sha256sum >/dev/null 2>&1; then
	(cd "$stage" && sha256sum --check SHA256SUMS) || fail "$asset does not match SHA256SUMS"
else
	(cd "$stage" && shasum -a 256 --check SHA256SUMS) || fail "$asset does not match SHA256SUMS"
fi
log "releasing $(cat "$stage/SHA256SUMS") as $tag for $EXPECTED_COMMIT"

# The release is a prerelease while the profile is uncalibrated: its scores are
# guesses. It never becomes the latest release, which main-latest and the
# calibrated builds would otherwise compete for.
flags=(--latest=false)
profile_words="Benchmark profile $profile"
case "$profile" in
*uncalibrated*)
	flags+=(--prerelease)
	profile_words="$profile_words (uncalibrated: its weights and constants are expert guesses)"
	;;
esac
notes="js-prueffactory $package_version, built from $EXPECTED_COMMIT on $branch after every job of the ci workflow passed. $profile_words. This build never changes. It fixes the tool and not the advisory database, which refreshes daily and is part of the Benchmark fingerprint: Reports of the same build are comparable when they ran on the same day. Install with: npm install --global https://github.com/$GH_REPO/releases/download/$tag/$asset"

# Create the release with both files in one call. --verify-tag stops when the
# tag does not exist and --target names the commit that was checked (the tag
# was read above and points to it); no call changes a tag or an existing
# release.
write release create "$tag" "$stage/$asset" "$stage/SHA256SUMS" --verify-tag --target "$EXPECTED_COMMIT" "${flags[@]}" \
	--title "js-prueffactory $package_version" --notes "$notes"
log "done: $tag holds $asset and SHA256SUMS"
