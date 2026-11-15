// The usage text that `help`, `--help` and `-h` print, stated here word for
// word. It replaced the answer of the Go build (testdata/go-usage.json) under
// spec 22 ticket 14, finding C7: the old text said that `--fast` skips the
// slow Checks, named no `help` command and no defaults. A change of the text
// edits this file and the usage text of cli.ts together.

export const usageText = `usage:
  js-prueffactory test <path> [--format json|markdown|json,markdown] [--output-dir <dir>]
                              [--budget <duration>] [--fast]
                              [--only <checks>] [--exclude <checks>]
  js-prueffactory benchmark <path> [the same flags as test]
  js-prueffactory list-checks <path> [--format markdown|json] [--fast] [--only <checks>] [--exclude <checks>]
  js-prueffactory version
  js-prueffactory help

help, --help and -h print this text and exit with 0.
version and --version print one line, the name, the version and the commit
of the build (source for a build run from the sources), and exit with 0.

Checks the JavaScript project in <path> without modifying it and writes
report.json and report.md into a new report folder. The folder is printed as
the only line on stdout; progress goes to stderr. benchmark runs the same Checks
and adds a 0 to 100 score, labelled uncalibrated, and a Verdict; the Verdict
never changes the exit code.

--only and --exclude take comma-separated Check IDs or families (the part of an
ID before the first dot) and may repeat. list-checks shows the Catalog and what
applies to <path> without Docker and without writing files.

flags, the commands that take them and their defaults:
  --only <checks>: all; default: every Check
  --exclude <checks>: all; default: none
  --budget <duration>: test, benchmark; default: 2h, 30m with --fast
  --fast: all; default: off
  --output-dir <dir>: test, benchmark; default: \${XDG_STATE_HOME:-~/.local/state}/js-prueffactory/runs/<run-id>/
  --format <list>: test, benchmark; default: both (json,markdown)
  --format <name>: list-checks; default: markdown

--fast: Lowers the default Budget to 30 minutes and skips the Checks that
list-checks marks as skipped by --fast. This build implements none of them:
list-checks marks only planned Checks. An explicit --budget always wins.

--format on list-checks takes markdown or json, never a list, and prints the
result to stdout.

exit codes: 0 all selected applicable Checks completed, no Gate fired;
1 a Gate fired; 2 no Gate fired but a Check did not complete; 3 usage error,
Docker unreachable or internal error; 130 interrupted.
`;
