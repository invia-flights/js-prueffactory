#!/usr/bin/env bash
# CI readiness check: proves that js-prueffactory works next to a docker:dind
# service the way a CI job with a service container runs it.
#
# It packs the npm tarball (what `npm run pack:tarball` builds) or takes one
# that exists (--tarball), starts the dind service and a Node container with
# the Docker CLI on a shared network, installs the tarball there with
# `npm install --global`, and runs the tool against a testdata project with
# DOCKER_HOST=tcp://docker:2375 and no TTY. It fails unless the Run exits 0,
# writes a valid Report from the commit stamped into the tarball into an
# --output-dir inside the project (the way CI publishes it as an artifact),
# and leaves no resource of its own in the dind daemon. The tool's own cache
# volumes (label js-prueffactory.cache: npm cache, toolset, advisory
# database) are expected to remain in the dind daemon and are not counted as
# leftovers.
#
# The Docker CLI and the dind service are the version the toolset pins for the
# tool's own Docker CLI (internal/toolset/dockercli.ts), and every image is
# named by digest. dev/ci_readiness.test.ts fails when one of them drifts from
# the toolset or loses its digest: change them together with the toolset.
#
# Usage: dev/ci-readiness.sh [--tarball <file>] [testdata-project]
#        (default project: clean-mocha)
#   --tarball <file>  install this tarball and do not pack, for example the one
#                     CI packed; without it the script packs the current commit
#
# Environment:
#   ONLY        Checks to run, passed as --only, one argument, whatever it
#               holds (default: a full Run with the default Selection, which
#               passes on clean-mocha and valkey-service, ticket 26).
#   KEEP=1      leave the containers, the volume and the network behind for
#               inspection
#
# It needs node (24 or later) and `npm ci` in the repository: the Report is
# validated (dev/reportcheck) on this machine, and without --tarball the
# tarball is built on it. The script talks to the Docker daemon of your
# environment (DOCKER_HOST, contexts) and creates only resources named
# prueffactory-ci-readiness-<id>*, all labelled prueffactory-ci-readiness=<id>.
# It removes them when it ends and fails when one is left. The dind container
# is privileged, as the dind image requires.

set -euo pipefail

# The images, by digest. The Docker CLI is the toolset's pin; the dind service
# has the same version; the Node image is the toolset's Node 24 on Alpine, as
# a CI job image would be. The tag in front of a digest tells a reader what
# the digest is; the container runtime pulls by the digest.
NODE_IMAGE=node:24.22.1-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53
DIND_IMAGE=docker:29.9.2-dind@sha256:9e79b879b177fbd72c34376a3dd3d91747da5db49e1f560f76aea59561471977
CLI_IMAGE=docker:29.9.2-cli@sha256:5e6baf67325a79f64ed3bed6863954d5e05d0f3d4e57cbdb14809346814bbfdb

usage() {
	echo "usage: dev/ci-readiness.sh [--tarball <file>] [testdata-project]" >&2
	exit 2
}

tarball=
project=clean-mocha
while [ $# -gt 0 ]; do
	case "$1" in
	--tarball)
		[ $# -ge 2 ] || usage
		tarball="$2"
		shift 2
		;;
	--tarball=*)
		tarball="${1#--tarball=}"
		shift
		;;
	-h | --help) usage ;;
	-*)
		echo "ci-readiness: unknown option $1" >&2
		usage
		;;
	*)
		project="$1"
		shift
		;;
	esac
done
ONLY="${ONLY:-}"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/testdata/projects/$project"
[ -d "$src" ] || { echo "ci-readiness: no testdata project $src" >&2; exit 2; }
if [ -n "$tarball" ]; then
	[ -f "$tarball" ] || { echo "ci-readiness: no tarball $tarball" >&2; exit 2; }
	tarball="$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")"
fi
command -v docker >/dev/null || { echo "ci-readiness: docker CLI not found" >&2; exit 2; }
command -v node >/dev/null || { echo "ci-readiness: node not found" >&2; exit 2; }
[ -d "$root/node_modules" ] || { echo "ci-readiness: run npm ci in $root first" >&2; exit 2; }

id="$(date -u +%Y%m%dT%H%M%S)-$RANDOM"
prefix="prueffactory-ci-readiness-$id"
net="$prefix-net"
dind="$prefix-dind"
dind_data="$prefix-dind-data"
tool="$prefix-tool"
cli="$prefix-cli"
label="prueffactory-ci-readiness=$id"
work="$(mktemp -d "${TMPDIR:-/tmp}/$prefix.XXXXXX")"

# What a CI job has: the project checked out below CI_PROJECT_DIR, and the
# Report folder inside it.
ci_project_dir="/builds/group/$project"
output_dir="$ci_project_dir/.output/js-prueffactory"

log() { printf 'ci-readiness: %s\n' "$*" >&2; }
fail() { log "FAIL: $*"; exit 1; }

cleanup() {
	local status=$?
	if [ "$status" -ne 0 ]; then
		log "dind log (last 30 lines):"
		docker logs --tail 30 "$dind" >&2 2>&1 || true
	fi
	docker rm -f -v "$cli" >/dev/null 2>&1 || true
	if [ "${KEEP:-}" = 1 ]; then
		log "KEEP=1: left $tool, $dind, $dind_data and $net in place; remove with: docker rm -f -v $tool $dind; docker volume rm $dind_data; docker network rm $net"
	else
		docker rm -f -v "$tool" "$dind" >/dev/null 2>&1 || true
		docker volume rm -f "$dind_data" >/dev/null 2>&1 || true
		docker network rm "$net" >/dev/null 2>&1 || true
		# Nothing of this script's may stay on the daemon of this machine.
		local left
		left="$(
			docker ps -a --filter "label=$label" --format 'container {{.Names}}' 2>&1 || true
			docker network ls --filter "label=$label" --format 'network {{.Name}}' 2>&1 || true
			docker volume ls --filter "label=$label" --format 'volume {{.Name}}' 2>&1 || true
		)"
		if [ -n "$left" ]; then
			log "FAIL: resources of this script are left behind:"
			printf '%s\n' "$left" >&2
			status=1
		fi
	fi
	rm -rf "$work"
	exit "$status"
}
trap cleanup EXIT

# Run a command in the tool container, which is wired to dind. No -t and no -i:
# the tool must work without a TTY, like in a CI job.
in_tool() { docker exec -e DOCKER_HOST=tcp://docker:2375 -e CI_PROJECT_DIR="$ci_project_dir" "$tool" "$@"; }

if [ -z "$tarball" ]; then
	log "packing the npm tarball"
	tarball="$work/js-prueffactory.tgz"
	(cd "$root" && node dev/pack/main.ts -o "$tarball" >&2)
else
	log "using the tarball $tarball"
fi
# The commit the pack tool stamped into the tarball: what the Report must name.
# A tarball packed with --allow-dirty carries vcsDirty: true; it does not pass
# for a build of a commit, so the script refuses it.
stamp="$(tar -xzOf "$tarball" package/package.json | node -e '
const m = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.stdout.write(String(m.vcsRevision) + "\n" + String(m.vcsDirty === true));
')" || fail "cannot read the stamp from the tarball $tarball"
commit="${stamp%%$'\n'*}"
dirty="${stamp#*$'\n'}"
[ -n "$commit" ] && [ "$commit" != undefined ] || fail "the tarball $tarball carries no commit stamp"
[ "$dirty" != true ] || fail "the tarball $tarball was packed from a tree with uncommitted changes (dirty); pack a clean commit"

log "copying the docker CLI out of $CLI_IMAGE"
docker create --name "$cli" --label "$label" "$CLI_IMAGE" >/dev/null
docker cp "$cli:/usr/local/bin/docker" "$work/docker"
docker rm -f -v "$cli" >/dev/null

log "starting $DIND_IMAGE and the tool container ($NODE_IMAGE) on network $net"
docker network create --label "$label" "$net" >/dev/null
docker volume create --label "$label" "$dind_data" >/dev/null
docker run -d --privileged --name "$dind" --label "$label" --network "$net" --network-alias docker \
	-v "$dind_data:/var/lib/docker" -e DOCKER_TLS_CERTDIR= "$DIND_IMAGE" >/dev/null
docker run -d --name "$tool" --label "$label" --network "$net" --entrypoint sleep "$NODE_IMAGE" infinity >/dev/null
docker cp "$work/docker" "$tool:/usr/local/bin/docker"

log "installing the tarball with npm install --global"
docker cp "$tarball" "$tool:/tmp/js-prueffactory.tgz"
in_tool npm install --global --no-audit --no-fund /tmp/js-prueffactory.tgz >&2 || fail "npm could not install the tarball"
in_tool sh -c 'command -v js-prueffactory' >/dev/null || fail "the tarball installed no js-prueffactory command"

log "waiting for the dind daemon"
ready=
for _ in $(seq 1 60); do
	if in_tool docker info >/dev/null 2>&1; then ready=1; break; fi
	sleep 1
done
[ -n "$ready" ] || fail "the dind daemon did not become ready within 60 seconds"

log "copying $project into the tool container"
in_tool mkdir -p "$ci_project_dir"
docker cp "$src/." "$tool:$ci_project_dir"

in_tool sh -c 'test ! -t 0 && test ! -t 1 && test ! -t 2' || fail "the tool container has a TTY; the check must run without one"

# Watch the dind daemon (fresh, only the tool uses it), so a Run that never touched it cannot pass for a clean one.
# --since 0 replays what happened before the watcher attached, so it is enough to wait until its process runs.
docker exec -d -e DOCKER_HOST=tcp://docker:2375 "$tool" sh -c \
	'exec docker events --since 0 --format "{{.Type}} {{.Action}}" >/tmp/events.log 2>&1'
for _ in $(seq 1 50); do
	if in_tool pgrep -f 'docker events' >/dev/null 2>&1; then break; fi
	sleep 0.2
done

# The arguments of the tool are an array, so that nothing in ONLY is read as
# shell syntax. The ${a[@]+...} form keeps bash 3.2 (macOS) from failing on an
# empty array under set -u.
only_args=()
[ -z "$ONLY" ] || only_args=(--only "$ONLY")
log "running: js-prueffactory test $ci_project_dir --output-dir $output_dir${ONLY:+ --only <ONLY>}"
set +e
in_tool js-prueffactory test "$ci_project_dir" --output-dir "$output_dir" ${only_args[@]+"${only_args[@]}"} \
	>"$work/stdout.log" 2>"$work/stderr.log"
code=$?
set -e
cat "$work/stderr.log" >&2
[ "$code" -eq 0 ] || fail "js-prueffactory exited with $code, want 0"

stdout="$(cat "$work/stdout.log")"
[ "$stdout" = "$output_dir" ] || fail "stdout is '$stdout', want only the report folder $output_dir"
if grep -q "$(printf '\033')" "$work/stderr.log"; then fail "stderr contains ANSI escape codes"; fi

log "validating the Report"
docker cp "$tool:$output_dir" "$work/report"
node "$root/dev/reportcheck/main.ts" "$work/report" || fail "the Report is not valid"
revision="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).producer.vcs_revision))' "$work/report/report.json")"
[ "$revision" = "$commit" ] || fail "the Report names producer revision $revision, want the stamped $commit: the installed tarball did not run"

log "checking that the Run used the dind daemon and left nothing behind"
in_tool grep -q '^volume create' /tmp/events.log || fail "no volume was created in the dind daemon; the Run did not use it"
in_tool grep -q '^container create' /tmp/events.log || fail "no container was created in the dind daemon; the Run did not use it"
# The single quotes keep the loop for the shell inside the container.
# shellcheck disable=SC2016
leftovers="$(in_tool sh -c '
	for f in "label=js-prueffactory.run-id" "name=jspf-"; do
		docker ps -a --filter "$f" --format "container {{.Names}}"
		docker volume ls --filter "$f" --format "volume {{.Name}} {{.Labels}}" | grep -v "js-prueffactory.cache=" || true
		docker network ls --filter "$f" --format "network {{.Name}}"
	done')"
[ -z "$leftovers" ] || fail "resources of the Run are left in the dind daemon:
$leftovers"

log "OK: $project ran from the npm tarball next to $DIND_IMAGE without a TTY, wrote a valid Report and left no labelled resources"
