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
#   DRY_RUN=1       read what is needed, check everything, print each `gh`
#                   call that would write instead of making it
#
# The order, and what each step leaves behind when it fails:
#   1. The commit is no longer the head of the branch: say so and exit 0, so
#      the older run publishes nothing and does not fail. Nothing changed.
#   2. The tarball does not match SHA256SUMS, is not stamped with the commit
#      under test or carries the dirty flag: exit 1. Nothing changed.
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
tarball="$folder/$TARBALL_NAME"
sums="$folder/SHA256SUMS"
[ -f "$tarball" ] || fail "$tarball is missing"
[ -f "$sums" ] || fail "$sums is missing"
# The checksum file lists the tarball and nothing else, so that a check of
# another file cannot pass for a check of the tarball.
sum_lines="$(wc -l <"$sums" | tr -d ' ')"
if [ "$sum_lines" != 1 ] || ! grep -Eq "^[0-9a-f]{64}  $TARBALL_NAME\$" "$sums"; then
	fail "$sums must hold exactly one line: the checksum of $TARBALL_NAME"
fi
if command -v sha256sum >/dev/null 2>&1; then
	(cd "$folder" && sha256sum --check SHA256SUMS) || fail "$TARBALL_NAME does not match SHA256SUMS"
else
	(cd "$folder" && shasum -a 256 --check SHA256SUMS) || fail "$TARBALL_NAME does not match SHA256SUMS"
fi
stamp="$(tar -xzOf "$tarball" package/package.json | node -e '
const m = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.stdout.write(String(m.vcsRevision) + "\n" + String(m.vcsDirty === true));
')" || fail "cannot read the stamp from $tarball"
stamped="${stamp%%$'\n'*}"
dirty="${stamp#*$'\n'}"
[ "$dirty" != true ] || fail "$tarball was packed from a tree with uncommitted changes (dirty): it is not a build of $EXPECTED_COMMIT"
[ "$stamped" = "$EXPECTED_COMMIT" ] || fail "$tarball is stamped $stamped, not $EXPECTED_COMMIT"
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
