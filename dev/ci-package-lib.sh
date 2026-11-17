# shellcheck shell=bash
# Shared by dev/ci-publish.sh and dev/ci-release.sh: the check of the artifact
# `package-tarball` of the `pack` job. Sourced, never run.
#
# The caller defines fail() (print a message, exit 1) and log() (print a
# message), and sets TARBALL_NAME.

# check_package <folder> <commit> checks that <folder> holds the bytes that
# `pack` built from <commit>: SHA256SUMS lists the tarball and nothing else and
# matches it, the package.json inside is stamped with the commit, and the
# stamp carries no dirty flag. It calls fail() for anything else and changes
# nothing. It sets package_version to the version that package.json inside the
# tarball carries, which must be MAJOR.MINOR.PATCH with an optional
# -suffix of letters, digits and dots.
check_package() {
	local folder="$1" commit="$2" tarball sums sum_lines stamp stamped dirty shown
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
process.stdout.write(String(m.vcsRevision) + "\n" + String(m.vcsDirty === true) + "\n" + String(m.version));
')" || fail "cannot read the stamp from $tarball"
	stamped="${stamp%%$'\n'*}"
	stamp="${stamp#*$'\n'}"
	dirty="${stamp%%$'\n'*}"
	package_version="${stamp#*$'\n'}"
	[ "$dirty" != true ] || fail "$tarball was packed from a tree with uncommitted changes (dirty): it is not a build of $commit"
	[ "$stamped" = "$commit" ] || fail "$tarball is stamped $stamped, not $commit"
	# The version goes into a path, release notes and a workflow command, so it
	# is a plain semantic version or the build is refused. The message shows
	# only printable characters of the start of the value.
	if ! [[ "$package_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
		shown="$(printf '%s' "$package_version" | head -c 40 | LC_ALL=C tr -c 'A-Za-z0-9.+-' '?')"
		fail "the version in package.json of $tarball is not a semantic version (MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH-suffix); it starts with \"$shown\""
	fi
}
