#!/usr/bin/env bash
# Checks the installed js-prueffactory for the `pack` job of
# .github/workflows/ci.yml: the job installs the packed tarball globally and
# calls this script with the program on PATH, so it runs the installed copy and
# not the sources.
#
# Usage: dev/ci-installed-check.sh <version> <commit> <test-project>
#
# It fails (exit 1) unless
#   - `js-prueffactory version` prints exactly `js-prueffactory <version>
#     <commit>`: the commit under test, no `source`, no `dirty`,
#   - `js-prueffactory help` exits 0 and prints something,
#   - `js-prueffactory list-checks <test-project> --format json` exits 0 and
#     shows at least one selected Check that applies to the project.
# Exit 2 is a usage error. It needs no Docker and writes no file.

set -euo pipefail

if [ "$#" -ne 3 ]; then
	echo "usage: dev/ci-installed-check.sh <version> <commit> <test-project>" >&2
	exit 2
fi
version="$1"
commit="$2"
project="$3"

if ! command -v js-prueffactory >/dev/null 2>&1; then
	echo "ci-installed-check: js-prueffactory is not on PATH; install the tarball first" >&2
	exit 2
fi
command -v node >/dev/null 2>&1 || { echo "ci-installed-check: node not found" >&2; exit 2; }

fail() {
	echo "ci-installed-check: $*" >&2
	exit 1
}

echo "installed program: $(command -v js-prueffactory)"

if ! line="$(js-prueffactory version)"; then
	fail "js-prueffactory version exited with an error"
fi
expected="js-prueffactory $version $commit"
echo "version: $line"
if [ "$line" != "$expected" ]; then
	fail "version printed '$line' but the build under test is '$expected' (a commit of source, another commit or the word dirty means the tarball is not the checkout)"
fi

if ! helptext="$(js-prueffactory help)"; then
	fail "js-prueffactory help exited with an error"
fi
[ -n "$helptext" ] || fail "js-prueffactory help printed nothing"
echo "help: ok"

if ! listing="$(js-prueffactory list-checks "$project" --format json)"; then
	fail "js-prueffactory list-checks $project exited with an error"
fi
# Prints the number of selected Checks that apply to the project.
if ! applicable="$(printf '%s' "$listing" | node -e '
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { text += chunk; });
  process.stdin.on("end", () => {
    const checks = JSON.parse(text).checks;
    const n = checks.filter((c) => c.selected === true && c.applicability.some((a) => a.applicability === "applicable")).length;
    process.stdout.write(String(n));
  });
' 2>/dev/null)"; then
	fail "list-checks did not print the JSON listing of Checks"
fi
[[ "$applicable" =~ ^[0-9]+$ ]] || fail "list-checks did not print a count of Checks that apply to $project"
if [ "$applicable" -lt 1 ]; then
	fail "list-checks shows no Check that applies to $project"
fi
echo "list-checks: $applicable Checks apply to $project"
