#!/bin/sh
# The stand-in `docker` of the test kit (internal/testkit/docker.testutil.ts
# writes it into a temporary folder and fills the data folder it reads).
# It is a shell script, not a Node program, because a Run makes about 260
# calls and a shell starts in a few milliseconds.
#
#   <data>/scenario   what the test stated: daemon facts, answers
#   <data>/state      what the Run did: calls, containers, networks, volumes
#
# It never talks to a daemon and ignores DOCKER_HOST and the other variables.
# It records the environment the CLI was started with, as `env -0` prints it,
# in <data>/state/env: the first call writes it, and a Run starts every call
# with the same environment.
D='__DIR__'
S="$D/state"
A="$D/scenario"
[ -f "$S/env" ] || /usr/bin/env -0 >"$S/env"
PATH=/usr/bin:/bin:/usr/sbin:/sbin
# The record separators are the control characters that the test kit puts in
# place of the two names below, so that no command substitution forks here.
US='__US__'
RS='__RS__'
nl='
'
ALL="$*"

# The record: one write per call, so that parallel calls do not interleave. The
# shell's own printf writes in chunks of its stdio buffer (1 KiB on macOS), and
# a `docker create` line is longer than that, so the record goes into a file of
# this call first and `cat` appends it to the log with a single write.
rec=
for a in "$@"; do rec="$rec$a$US"; done
printf '%s%s' "$rec" "$RS" >"$S/rec-$$"
cat "$S/rec-$$" >>"$S/calls"

# A call that no answer covers fails and says which call it was.
uncovered() {
  cat "$S/rec-$$" >>"$S/unexpected"
  echo "stand-in docker: no answer for the call: docker $ALL" >&2
  exit 125
}

# gate waits until the file that the gate file of answer directory $1 names
# exists: the test opens the gate when it wants the call to go on.
gate() {
  [ -f "$1/gate" ] || return 0
  read -r _g <"$1/gate"
  while [ ! -e "$_g" ]; do sleep 0.05; done
}

# answer plays an answer directory: delay, gate, hang, output, exit code.
answer() {
  if [ -f "$1/delay" ]; then
    read -r delay <"$1/delay"
    sleep "$delay"
  fi
  gate "$1"
  if [ -f "$1/hang" ]; then
    while :; do sleep 1; done
  fi
  if [ -f "$1/stdout" ]; then cat "$1/stdout"; fi
  if [ -f "$1/stderr" ]; then cat "$1/stderr" >&2; fi
  read -r code <"$1/exit"
  exit "$code"
}

# lab reads the label $2 from the labels file $1: has=1 and val.
lab() {
  has=0
  val=
  [ -f "$1" ] || return 0
  while IFS= read -r _l; do
    case "$_l" in
    "$2="*)
      has=1
      val=${_l#"$2="}
      return 0
      ;;
    esac
  done <"$1"
}

has_image() {
  [ -f "$A/all-images" ] && return 0
  [ -f "$S/images" ] || return 1
  while IFS= read -r _l; do
    [ "$_l" = "$1" ] && return 0
  done <"$S/images"
  return 1
}

# volume_in_use says whether a container that still exists mounts volume $1.
volume_in_use() {
  for _c in "$S"/c/*; do
    [ -f "$_c/mounts" ] || continue
    while IFS= read -r _l; do
      case "$_l" in "$1":*) return 0 ;; esac
    done <"$_c/mounts"
  done
  return 1
}

# volumes_filled says whether every volume that container folder $1 mounts is
# filled, and that it mounts one.
volumes_filled() {
  _any=1
  [ -f "$1/mounts" ] || return 1
  while IFS= read -r _l; do
    [ -n "$_l" ] || continue
    [ -f "$S/v/${_l%%:*}/filled" ] || return 1
    _any=0
  done <"$1/mounts"
  return $_any
}

# fill_volumes marks the volumes that container folder $1 mounts writable.
fill_volumes() {
  [ -f "$1/mounts" ] || return 0
  while IFS= read -r _l; do
    case "$_l" in "" | *:ro) continue ;; esac
    [ -d "$S/v/${_l%%:*}" ] && : >"$S/v/${_l%%:*}/filled"
  done <"$1/mounts"
  return 0
}

# network_in_use says whether a container that still exists joined network $1.
network_in_use() {
  for _c in "$S"/c/*; do
    [ -f "$_c/net" ] || continue
    read -r _n <"$_c/net"
    [ "$_n" = "$1" ] && return 0
  done
  return 1
}

# list_kind prints the resources of one kind (c, n or v) that match the
# --filter, as docker ps, network ls and volume ls do.
list_kind() {
  kind=$1
  shift
  filter=
  fmt=
  quiet=0
  while [ $# -gt 0 ]; do
    case "$1" in
    --quiet | -q)
      quiet=1
      shift
      ;;
    --all | -a) shift ;;
    --filter)
      filter=$2
      shift 2
      ;;
    --format)
      fmt=$2
      shift 2
      ;;
    *) uncovered ;;
    esac
  done
  # The real CLI ignores --format when --quiet is also set: it says so on
  # stderr and prints IDs (a volume's ID is its name). A caller that passes
  # both gets IDs here too, so a test sees the mistake.
  if [ "$quiet" = 1 ] && [ -n "$fmt" ]; then
    echo "WARNING: Ignoring custom format, because both --format and --quiet are set." >&2
    fmt=
  fi
  for d in "$S/$kind"/*; do
    [ -d "$d" ] || continue
    n=${d##*/}
    case "$filter" in
    label=*=*)
      kv=${filter#label=}
      lab "$d/labels" "${kv%%=*}"
      [ "$has" = 1 ] && [ "$val" = "${kv#*=}" ] || continue
      ;;
    label=*)
      lab "$d/labels" "${filter#label=}"
      [ "$has" = 1 ] || continue
      ;;
    name=*)
      case "$n" in *"${filter#name=}"*) ;; *) continue ;; esac
      ;;
    "") ;;
    *) uncovered ;;
    esac
    if [ -n "$fmt" ]; then
      # The Go template of --format: {{.ID}}, {{.Name}} and {{.Label "key"}}.
      out=
      rest=$fmt
      while :; do
        case "$rest" in
        *'{{'*) ;;
        *) break ;;
        esac
        out="$out${rest%%'{{'*}"
        rest=${rest#*'{{'}
        tok=${rest%%'}}'*}
        rest=${rest#*'}}'}
        case "$tok" in
        .ID | .Name | .Names) out="$out$n" ;;
        .Label\ \"*)
          key=${tok#*\"}
          lab "$d/labels" "${key%\"*}"
          out="$out$val"
          ;;
        *) uncovered ;;
        esac
      done
      echo "$out$rest"
    elif [ "$quiet" = 1 ] && [ "$kind" != v ]; then
      # A container or network ID: twelve hex digits that are not the name.
      # shellcheck disable=SC2046 # cksum prints two words; $1 is the first
      set -- $(printf '%s' "$n" | cksum)
      printf '%012x\n' "$1"
    else
      echo "$n"
    fi
  done
}

# The overrides of single calls come first: the first whose pattern matches
# the arguments joined by spaces answers. A slowed call only waits, then goes
# on as if no override had matched.
for f in "$A"/calls/*; do
  [ -d "$f" ] || continue
  read -r pat <"$f/match"
  # shellcheck disable=SC2254 # a scenario's match pattern is a glob on purpose
  case "$*" in
  $pat)
    # An answer for the first N calls only: mkdir takes one of N tokens atomically.
    if [ -f "$f/times" ]; then
      read -r _times <"$f/times"
      _n=1
      _took=0
      while [ "$_n" -le "$_times" ]; do
        if mkdir "$S/times-${f##*/}-$_n" 2>/dev/null; then
          _took=1
          break
        fi
        _n=$((_n + 1))
      done
      [ "$_took" = 1 ] || continue
    fi
    if [ -f "$f/slow" ]; then
      read -r delay <"$f/delay"
      sleep "$delay"
      break
    fi
    answer "$f"
    ;;
  esac
done

last=
for a in "$@"; do last=$a; done

case "$1" in
version)
  read -r line <"$A/version.json"
  echo "$line"
  ;;
info)
  read -r line <"$A/info.json"
  echo "$line"
  ;;
image)
  [ "$2" = inspect ] || uncovered
  if has_image "$last"; then
    echo "sha256:stand-in"
  else
    echo "Error response from daemon: No such image: $last" >&2
    exit 1
  fi
  ;;
pull)
  echo "$last" >>"$S/images"
  echo "$last"
  ;;
volume)
  case "$2" in
  create)
    shift 2
    labels=
    while [ $# -gt 1 ]; do
      case "$1" in
      --label)
        labels="$labels$2$nl"
        shift 2
        ;;
      *) uncovered ;;
      esac
    done
    if [ ! -d "$S/v/$1" ]; then
      mkdir -p "$S/v/$1"
      printf '%s' "$labels" >"$S/v/$1/labels"
    fi
    echo "$1"
    ;;
  ls)
    shift 2
    list_kind v "$@"
    ;;
  inspect)
    [ "$3" = --format ] || uncovered
    if [ ! -d "$S/v/$last" ]; then
      echo "Error response from daemon: get $last: no such volume" >&2
      exit 1
    fi
    key=${4#*\"}
    key=${key%\"*}
    lab "$S/v/$last/labels" "$key"
    echo "$val"
    ;;
  rm)
    shift 2
    force=0
    status=0
    for v in "$@"; do
      case "$v" in
      --force | -f)
        force=1
        continue
        ;;
      esac
      if [ ! -d "$S/v/$v" ]; then
        if [ "$force" = 0 ]; then
          echo "Error response from daemon: get $v: no such volume" >&2
          status=1
        fi
        continue
      fi
      if volume_in_use "$v"; then
        echo "Error response from daemon: remove $v: volume is in use - [stand-in]" >&2
        status=1
        continue
      fi
      rm -rf "$S/v/$v"
      echo "$v"
    done
    exit $status
    ;;
  *) uncovered ;;
  esac
  ;;
network)
  case "$2" in
  create)
    shift 2
    labels=
    while [ $# -gt 1 ]; do
      case "$1" in
      --internal) shift ;;
      --label)
        labels="$labels$2$nl"
        shift 2
        ;;
      *) uncovered ;;
      esac
    done
    if [ -d "$S/n/$1" ]; then
      echo "Error response from daemon: network with name $1 already exists" >&2
      exit 1
    fi
    mkdir -p "$S/n/$1"
    printf '%s' "$labels" >"$S/n/$1/labels"
    echo "$1"
    ;;
  ls)
    shift 2
    list_kind n "$@"
    ;;
  rm)
    shift 2
    status=0
    for n in "$@"; do
      if [ ! -d "$S/n/$n" ]; then
        echo "Error response from daemon: network $n not found" >&2
        status=1
        continue
      fi
      if network_in_use "$n"; then
        echo "Error response from daemon: error while removing network: network $n has active endpoints" >&2
        status=1
        continue
      fi
      rm -rf "$S/n/$n"
      echo "$n"
    done
    exit $status
    ;;
  *) uncovered ;;
  esac
  ;;
ps)
  shift
  list_kind c "$@"
  ;;
create)
  shift
  rest="$*"
  name=
  net=
  labels=
  mounts=
  endmarker=
  while [ $# -gt 0 ]; do
    case "$1" in
    --env)
      # Only the end marker is kept: an answer that prints it plays a test
      # process that ended its reporter's run and then kept running.
      case "$2" in JSPF_END_MARKER=*) endmarker=${2#JSPF_END_MARKER=} ;; esac
      shift 2
      ;;
    --name)
      name=$2
      shift 2
      ;;
    --label)
      labels="$labels$2$nl"
      shift 2
      ;;
    --volume)
      mounts="$mounts$2$nl"
      shift 2
      ;;
    --network)
      net=$2
      shift 2
      ;;
    --pull | --security-opt | --pids-limit | --cap-drop | --cap-add | --network-alias | --dns-opt | --cpus | --memory | --memory-swap | --log-driver | --log-opt | --workdir | --entrypoint) shift 2 ;;
    -*) uncovered ;;
    *) break ;;
    esac
  done
  image=$1
  [ -n "$name" ] && [ -n "$image" ] || uncovered
  conflict() {
    rm -rf "$S/mk.$"
    echo "Error response from daemon: Conflict. The container name \"/$name\" is already in use by container \"stand-in\". You have to remove (or rename) that container to be able to reuse that name." >&2
    exit 1
  }
  [ ! -d "$S/c/$name" ] || conflict
  if ! has_image "$image"; then
    echo "Error response from daemon: No such image: $image" >&2
    exit 1
  fi
  ans=
  for f in "$A"/containers/*; do
    [ -d "$f" ] || continue
    read -r pat <"$f/match"
    # shellcheck disable=SC2254 # a scenario's match pattern is a glob on purpose
    case "$rest" in $pat)
      ans=$f
      break
      ;;
    esac
  done
  [ -n "$ans" ] || uncovered
  # The container appears in one step, as in a daemon: a client that is killed
  # in the middle leaves no container or a whole one, never one without labels
  # that no cleanup can find.
  mk="$S/mk.$$"
  mkdir -p "$mk"
  printf '%s' "$labels" >"$mk/labels"
  printf '%s' "$mounts" >"$mk/mounts"
  echo "$net" >"$mk/net"
  printf '%s' "$endmarker" >"$mk/endmarker"
  echo "$ans" >"$mk/answer"
  # A name is taken in one step, as in a daemon: of two creates of one name at
  # the same time exactly one succeeds. The folder is the mutex of the name for
  # the two commands between the check and the move.
  mkdir "$S/creating-$name" 2>/dev/null || conflict
  if [ -d "$S/c/$name" ]; then
    rmdir "$S/creating-$name"
    conflict
  fi
  mv "$mk" "$S/c/$name"
  rmdir "$S/creating-$name"
  echo "$name"
  ;;
cp)
  case "$2" in
  -)
    c=${3%%:*}
    # The files a Run copies into a container stay readable for the test
    # (copiedIn of the test kit), after the container is gone.
    cat >>"$S/in-$c.tar"
    if [ ! -d "$S/c/$c" ]; then
      echo "Error response from daemon: No such container: $c" >&2
      exit 1
    fi
    ;;
  *:*)
    [ "$3" = - ] || uncovered
    c=${2%%:*}
    p=${2#*:}
    if [ ! -d "$S/c/$c" ]; then
      echo "Error response from daemon: No such container: $c" >&2
      exit 1
    fi
    read -r ans <"$S/c/$c/answer"
    if [ ! -f "$ans/files$p" ]; then
      echo "Error response from daemon: Could not find the file $p in container $c" >&2
      exit 1
    fi
    tar -cf - -C "$ans/files${p%/*}" "${p##*/}"
    ;;
  *) uncovered ;;
  esac
  ;;
start)
  attach=0
  for a in "$@"; do
    case "$a" in --attach | -a) attach=1 ;; esac
  done
  d="$S/c/$last"
  if [ ! -d "$d" ]; then
    echo "Error response from daemon: No such container: $last" >&2
    exit 1
  fi
  read -r ans <"$d/answer"
  if [ -f "$ans/delay" ]; then
    read -r delay <"$ans/delay"
    sleep "$delay"
  fi
  gate "$ans"
  if [ -f "$ans/oom" ]; then : >"$d/oom"; fi
  if [ -f "$ans/hang" ]; then
    : >"$d/running"
    [ "$attach" = 1 ] || exit 0
    # What the container wrote before it hung reaches the attached CLI.
    if [ -f "$ans/stdout" ]; then cat "$ans/stdout"; fi
    if [ -f "$ans/stderr" ]; then cat "$ans/stderr" >&2; fi
    if [ -f "$ans/prints-end-marker" ]; then cat "$d/endmarker" >&2; fi
    # Ends when stop or rm takes the marker away.
    while [ -f "$d/running" ]; do sleep 0.05; done
    exit 137
  fi
  if [ -f "$ans/lost" ] && [ "$attach" = 1 ]; then
    # A lost attach: part of the output reaches the CLI, which then fails with
    # its own error while the container goes on. inspect reports it running
    # for as many calls as the answer says, then exited with its code.
    : >"$d/running"
    cp "$ans/lost" "$d/lost"
    if [ -f "$ans/stdout" ]; then cat "$ans/stdout"; fi
    if [ -f "$ans/stderr" ]; then cat "$ans/stderr" >&2; fi
    echo "error during connect: unexpected EOF" >&2
    exit 1
  fi
  read -r code <"$ans/exit"
  # A volume that a container filled stays filled for the next one that asks.
  if [ -f "$ans/filled-only" ] && volumes_filled "$d"; then code=0; fi
  if [ "$code" = 0 ] && [ -f "$ans/fills" ]; then fill_volumes "$d"; fi
  echo "$code" >"$d/exit"
  if [ "$attach" = 0 ]; then
    # A started Service stays up until it is stopped or removed.
    [ "$code" = 0 ] && : >"$d/running"
    exit 0
  fi
  if [ -f "$ans/stdout" ]; then cat "$ans/stdout"; fi
  if [ -f "$ans/stderr" ]; then cat "$ans/stderr" >&2; fi
  exit "$code"
  ;;
inspect)
  [ "$2" = --format ] || uncovered
  d="$S/c/$last"
  if [ ! -d "$d" ]; then
    echo "Error: No such object: $last" >&2
    exit 1
  fi
  if [ -f "$d/lost" ]; then
    read -r _left <"$d/lost"
    if [ "$_left" = 0 ]; then
      # The container of a lost attach ends now.
      rm -f "$d/lost" "$d/running"
      read -r _ans <"$d/answer"
      read -r _code <"$_ans/exit"
      echo "$_code" >"$d/exit"
    elif [ "$_left" != forever ]; then
      echo $((_left - 1)) >"$d/lost"
    fi
  fi
  code=0
  if [ -f "$d/exit" ]; then read -r code <"$d/exit"; fi
  oom=false
  if [ -f "$d/oom" ]; then oom=true; fi
  running=false
  if [ -f "$d/running" ]; then running=true; fi
  case "$3" in
  '{{json .State}}')
    printf '{"Running":%s,"ExitCode":%s,"OOMKilled":%s}\n' "$running" "$code" "$oom"
    ;;
  '{{.State.Running}}')
    echo "$running"
    ;;
  *) uncovered ;;
  esac
  ;;
stop)
  d="$S/c/$last"
  if [ ! -d "$d" ]; then
    echo "Error response from daemon: No such container: $last" >&2
    exit 1
  fi
  if [ -f "$d/running" ]; then
    rm -f "$d/running" "$d/lost"
    echo 137 >"$d/exit"
  fi
  echo "$last"
  ;;
rm)
  shift
  force=0
  status=0
  for c in "$@"; do
    case "$c" in
    --force | -f)
      force=1
      continue
      ;;
    -*) continue ;;
    esac
    if [ ! -d "$S/c/$c" ]; then
      if [ "$force" = 0 ]; then
        echo "Error response from daemon: No such container: $c" >&2
        status=1
      fi
      continue
    fi
    rm -rf "$S/c/$c"
    echo "$c"
  done
  exit $status
  ;;
exec)
  d="$S/c/$2"
  if [ ! -d "$d" ]; then
    echo "Error response from daemon: No such container: $2" >&2
    exit 1
  fi
  if [ ! -f "$d/running" ]; then
    echo "Error response from daemon: container $2 is not running" >&2
    exit 1
  fi
  ;;
logs)
  d="$S/c/$last"
  if [ ! -d "$d" ]; then
    echo "Error: No such container: $last" >&2
    exit 1
  fi
  read -r ans <"$d/answer"
  if [ -f "$ans/stdout" ]; then cat "$ans/stdout"; fi
  if [ -f "$ans/stderr" ]; then cat "$ans/stderr" >&2; fi
  ;;
*)
  uncovered
  ;;
esac
exit 0
