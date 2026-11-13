<p align="center">
  <img src="assets/images/icon.png" width="200" alt="js-prueffactory icon: a machine with a JS badge inspects a code file and turns it into a report">
</p>

# js-prueffactory

js-prueffactory checks a JavaScript project and reports, in one place, what is wrong with it and what could not be checked.

You point it at a project folder. It copies the project into Docker containers, installs the dependencies there, runs the project's own tests and its other Checks, and writes `report.json` for coding agents and `report.md` for people. The project folder stays byte-for-byte unchanged, and every Run proves that with a hash at the end. It needs Node 24 or newer and Docker on your machine.

```sh
npm install --global https://github.com/invia-flights/js-prueffactory/releases/download/main-latest/js-prueffactory.tgz
js-prueffactory test ~/code/my-service
```

`benchmark` runs the same Checks and adds a score from 0 to 100 for how well the project is implemented. Use it to compare several attempts at the same task, for example the code different LLMs wrote for the same feature.

The tool never calls an LLM and never repairs code.

## How a Run works

1. **Snapshot.** Copy every file except `node_modules/` and `.git/`, uncommitted changes included, and hash the copy.
2. **Discovery.** Read files to find packages, Node versions, test commands and compose Services. No project code runs.
3. **Preparation.** Pull pinned images, run `npm ci --ignore-scripts` and then the lifecycle scripts per package, and fetch the vulnerability database, the Kubernetes schemas and the registry data. Containers have internet access.
4. **Execution.** Run the secret scan first, then every selected Check in containers on a Docker network without internet access, with fresh Services such as Valkey.
5. **Report.** Write the Report and artifacts with secrets redacted, then re-hash the Original to prove nothing changed.

## Terms

The code, the Report and this README use a fixed vocabulary.

| Word | Meaning |
|---|---|
| Original | The project folder you hand to a Run. The tool only reads it. |
| Run | One `test` or `benchmark` call on one Original. It writes exactly one Report. |
| Check | One kind of examination with a stable dotted ID, such as `tests.existing`. The part before the dot is its family. "Test" always means the project's own tests. |
| Context | One combination of package, Node version and image. `C-0001` is the project Context for project-wide Checks. Each package gets its own. |
| Suite | One test command of a package, named after its npm script, such as `scripts.test`. |
| Finding | One observation with location and evidence: a defect, a suspicion or a hint. |
| Gate | A Finding that fails the Run with exit code 1. |
| Limitation | Something that was not checked or cannot be known, always with a reason code. |
| Budget | The maximum wall-clock time of a whole Run, Preparation included. |
| Service | A container the Run starts for the tests, such as Valkey or Postgres. |
| Init service | A compose service the Run does not start that prepares a Service the Run does start, for example by migrating its schema, whose image is the project's own and whose command ends by itself: the tool needs evidence for that, and a service whose command is classed `application`, `test_runner` or `not_classified` is never an Init service. While the Run does not start it, the Suites that may use that Service are marked `init_service_not_started` and their failed tests are not Gates. _Avoid_: init container, migration container. |

## Requirements

- macOS on Apple silicon, or Linux. Windows and WSL are not supported.
- Node 24 or newer, with `npm`. The tool is a TypeScript program that runs on Node. On an older Node it exits with code 3 and says so.
- The `docker` CLI and a running Docker daemon with API 1.41 or newer, which is Docker Engine 20.10 or newer. Docker Desktop works. The tool calls only the `docker` command, so Docker contexts and `DOCKER_HOST` work as usual.
- Internet access for the Preparation phase.
- Optional: the `git` CLI. With it, the Report records the commit and whether the working tree is dirty. Without it, the dirty state is `unknown`.

The project's own Node, npm and every linter run in pinned images, so the Node on your machine only runs the tool itself.

## Installation

Every push to `main` whose tests pass replaces the package tarball in the prerelease [`main-latest`](https://github.com/invia-flights/js-prueffactory/releases/tag/main-latest). The URL stays the same:

```sh
npm install --global https://github.com/invia-flights/js-prueffactory/releases/download/main-latest/js-prueffactory.tgz
js-prueffactory help
```

`SHA256SUMS` in the same release lists the checksum of `js-prueffactory.tgz`. Nothing is published to the npm registry. Because the download is always the newest `main`, two Reports can come from different builds. `producer.vcs_revision` in `report.json` names the commit the tarball was built from.

## Build from source

```sh
npm ci --ignore-scripts                 # the tool's own dependencies and development tools
npm run pack:tarball                    # js-prueffactory.tgz, stamped with the current commit
npm install --global ./js-prueffactory.tgz
```

The packing step refuses to run outside a work tree with a commit, because a Report must name the commit it came from. During development, `node bin/js-prueffactory.js test <path>` runs the sources directly. The commands for tests and linting are in [AGENTS.md](AGENTS.md).

## Quick start

The examples use `testdata/projects/failing-test`, a made-up project with one passing and one failing Mocha test.

1. See what would run. `list-checks` needs no Docker and writes no files.

   ```sh
   js-prueffactory list-checks testdata/projects/failing-test
   ```

   It prints every Check with its Applicability, the Contexts with the Node version chosen for each, the Suites of every package and the compose services, each with whether the Run starts it, the compose file whose definition the Run uses and the other files that also name it. `unknown` means the answer depends on something only the install reveals. `tool_error` means the Check failed while the tool decided whether it applies, a bug of the tool and not of your project: the row says so, followed by the name of the error's class, and stderr gets one warning with the Check ID and the stack for a bug report. `list-checks` still exits 0 and every other row is unaffected. A Run reports that execution as `tool_error` with reason code `internal_error`, without running the Check, and exits 2 unless a Gate fires; a Check the Selection leaves out is reported as left out, and the exit code does not change. A package whose tests the tool cannot run shows the reason here.

   The output can go into a pipe: `js-prueffactory list-checks . | head -1` prints one line and exits 0 without an error message when `head` closes the pipe, and a warning that cannot be written to a closed stderr is dropped. Ctrl-C (SIGINT) stops `list-checks` within a second and exits 130: while the listing is printed, and also while Discovery and the scan of the project's YAML and JSON files are still running, which give the event loop a turn at least every 50 ms.

2. Run the Checks.

   ```sh
   dir=$(js-prueffactory test testdata/projects/failing-test) || code=$?
   ```

   The only line on stdout is the report folder. Progress goes to stderr. Exit codes 1 and 2 are results, not tool errors, so a script with `set -e` must catch them as shown. Here the exit code is 1 because a test fails.

   A progress line is a UTC timestamp and a message without colour or control characters, so a CI log can hold it. The line of an execution holds the Check ID, the Context, the status, the reason code and the duration, for example `finished lint.correctness in C-0002: completed, no reason code, 0 finding(s), 75ms`. It holds no text of a tool: the reason text, the output of a tool and the details of a failure are in the Report, and a failed preparation prints only its reason code (for example `toolset preparation failed: toolset_unavailable`). A line with other free text, such as a warning of the cleanup, passes the same secret redaction as the Report with the values the Run knows at that moment, so a registered value is printed as `[REDACTED]`. What is printed before the Run has read the project (the warnings of the first Docker calls) is not redacted, because no value is known yet.

   The first Run is slow because it pulls images, installs the tool's own npm packages and downloads the vulnerability database. Later Runs reuse all of that, and `failing-test` then takes about 8 seconds. A real service takes longer, mostly for its own tests.

3. Read `$dir/report.md`, or `$dir/report.json` from an agent. Each Gate shows the location, the evidence, a re-run command for the tool and the Checks that verify a fix. A failing test also gets the native command that re-runs it, and `native_command_scope` says what that command runs (see "The re-run command of a failing test" below). For Mocha the command leaves out the project's own `--grep`, `--fgrep` and `--invert` and overrides a `grep` or `invert` of a Mocha config file, so that Mocha does not refuse the pair. Re-run commands call `js-prueffactory` as if it were on your `PATH`.

4. After a fix, run only the Checks that verify it:

   ```sh
   js-prueffactory test testdata/projects/failing-test --only tests.existing
   ```

5. Get a score:

   ```sh
   js-prueffactory benchmark testdata/projects/failing-test
   ```

## Commands and flags

| Command | What it does | Needs Docker |
|---|---|---|
| `test <path>` | Runs the selected Checks and writes the Report. | yes |
| `benchmark <path>` | Same as `test`, plus a 0 to 100 score and a Verdict. Same exit codes. | yes |
| `list-checks <path>` | Prints the Catalog and what applies to `<path>`. Writes no files. | no |
| `help` | Prints the usage text. | no |

| Flag | Commands | Default | Meaning |
|---|---|---|---|
| `--only <checks>` | all | every Check | Check IDs or family names, comma-separated, repeatable. |
| `--exclude <checks>` | all | none | Applied after `--only`. Same syntax. |
| `--budget <duration>` | `test`, `benchmark` | `2h`, `30m` with `--fast` | Maximum time of the whole Run as a Go duration, such as `45m`. Always wins over `--fast`. The smallest Budget is 2 minutes: the last 60 seconds of every Budget are kept for writing the Report, and 60 seconds are left for the work. A smaller value is a usage error (exit code 3) that says so, before any other work. Given twice, it is a usage error. |
| `--fast` | all | off | Lowers the default Budget to 30 minutes. |
| `--output-dir <dir>` | `test`, `benchmark` | see below | Where the Report goes. The folder must be new or empty; the Run creates it at the start and claims it with a marker (see below). An empty value, or the flag given twice, is a usage error. |
| `--format <list>` | all | both | `json`, `markdown` or `json,markdown`. `list-checks` prints one of them to stdout. Given twice, it is a usage error. |

The rules for all flags:

- Only `--only` and `--exclude` may be given more than once. `--format`, `--output-dir` and `--budget` given twice are usage errors that name the flag, even when both values are the same.
- The project path and `--output-dir` may not be empty. `test ""` is a usage error and never checks the current folder, so an empty shell variable cannot send the Run to the wrong place.
- Flags may stand before or after the path, with one dash or two. After a `--`, every argument is read as the path, so `test -- --odd-name` checks a folder of that name, and a second argument after it is an error. Error texts print flags with two dashes.

### Selecting Checks

- A family name selects every Check of that family. `--only security` selects all `security.*` Checks.
- An unknown name, or a selection that ends up empty, is a usage error with exit code 3. A selection that is not empty but names only Checks that apply nowhere in the project, such as `--only repository.helm` without a chart, is a Run that examined nothing: exit code 2 and the Limitation `nothing_examined`.
- Deselected Checks still appear in the Report, marked as deselected. "Scope completeness" counts only the selected ones, and the Benchmark treats deselected Checks as not measured, so excluding a failing Check never raises a score: with a Check of one of the four core areas deselected there is no single score at all.
- Prerequisites run even when not selected. `tests.existing` needs `package.install`, for example. They report no Findings and fire no Gates.
- `security.secrets` always runs, because redaction needs its results, and it runs first, before every other Check. Deselecting it only hides its Findings.

```sh
js-prueffactory test . --only security --exclude security.dependencies
js-prueffactory test . --only tests.existing,lint.existing
```

### Where the Report goes

Without `--output-dir`, every Run gets a new folder `${XDG_STATE_HOME:-~/.local/state}/js-prueffactory/runs/<run-id>/`. The run ID is the UTC start time, the project folder name and four random characters, such as `20261025T101500Z-my-service-k3f9`. The folder name is reduced to lowercase ASCII letters, digits and hyphens and cut to its first 40 characters, so a run ID is at most 62 characters long. Letters outside ASCII are dropped like any other character, so a folder name without a single ASCII letter or digit becomes `project`. No Run overwrites an earlier Report.

`XDG_STATE_HOME` counts only when it is an absolute path. A relative one is ignored with a warning on stderr, and the folder below the home folder is used. A home folder that is empty or relative leaves the tool without a default folder: that is a usage error that asks for `--output-dir`, and with `--output-dir` the Run goes on.

A report folder inside the project is allowed only when you pass it with `--output-dir`, as CI jobs do. The tool then leaves it out of the Snapshot and the unchanged-check.

The temporary folder of a Run (`TMPDIR`, else `/tmp`) holds the Snapshot. A temporary folder that lies inside the project, compared after symbolic links are resolved, is a usage error in the first second, so that the Snapshot never copies itself and the tool never writes into the project: `the temporary folder <path> lies inside the project; set TMPDIR to a folder outside it`.

The tool creates the report folder with its parents right after it has read the arguments, before it calls Docker, for `--output-dir` and for the default folder alike. A folder that cannot be created is a usage error with exit code 3 that carries the system's reason, so a read-only volume or an `XDG_STATE_HOME` that points at a file fails in the first second and not after the last Check.

The Run then creates the marker `.js-prueffactory-run` in the folder, with exclusive creation, so only one Run can hold a folder. The marker holds the run ID, the host name, the process ID and the start time. It is removed after the last file of the Report is written, and `reportcheck` ignores it. Two messages tell you about a marker:

- `another Run is writing into this folder, or one died there` is a usage error that prints the marker's content. Two jobs with the same new `--output-dir` end this way for the second job; no Docker resource is created.
- `belongs to a Run that did not finish and can be deleted` is the usage error for a folder that holds only a marker whose Run is not running on this machine any more. Delete the folder and start again. When the marker names another host, the message says to make sure that its Run has ended first.

A folder that holds other content next to a marker keeps the refusal for a folder that is not empty. A Run that ends without a Report, for example after a failed Docker check, removes its marker and, when it created the folder, the folder too; a folder that existed before is left empty. stdout still carries one line at the end, the report folder.

### Stopping a Run

The first interrupt removes the Run's containers, networks and volumes, writes a Report marked `cancelled` and exits with 130. An interrupt is Ctrl-C (SIGINT), SIGTERM, SIGHUP (a closed terminal or a dropped SSH session) or, during `test` and `benchmark`, the first failed write to stderr, which happens when a reader such as `head` in `js-prueffactory test . 2>&1 | head` closes the pipe. Progress lines written after that are dropped. A second interrupt of any of these kinds skips the Report and cleans up at once. A closed stderr that comes after another interrupt does not count as the second one. stdout carries one line, written at the end of the Run: when nobody reads it any more, the Report is still on disk and the exit code is the one the Run earned.

An interrupt before the Snapshot exists, while the tool checks Docker or sweeps the leftovers of dead Runs, ends without a Report. An interrupt while Discovery or the scan of the YAML and JSON files works on the Snapshot ends the same way, within a second. The exit code is 130, the last line on stderr is `interrupted before the Run started, no Report was written`, the report folder the Run created is removed together with its marker, and no Docker resource or temporary folder is left. A report folder that existed before the Run is left empty.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every selected applicable Check completed and no Gate fired. |
| 1 | At least one Gate fired. |
| 2 | No Gate fired, but at least one selected Check did not complete, for example because the Budget ran out or the project uses Jest. It is also the code of a Run that examined nothing: no selected Check applies (the Limitation `nothing_examined`) or the project has no `package.json` (the Limitation `no_package_found`). |
| 3 | A usage error, a Docker problem or an internal error. A Docker problem is `docker` missing or a daemon that is unreachable, too old or does not answer. An internal error is a bug of the tool; see below. A Report that cannot be written, or that fails its own validation, also exits with 3 and says why. |
| 130 | Interrupted by SIGINT, SIGTERM, SIGHUP or, during `test` and `benchmark`, a closed stderr. |

A usage error prints one line, `js-prueffactory: <the reason>`, and no stack. Every other error that nothing planned for is an internal error: stderr gets a block that starts with `internal error:` and shows the message and the stack, please attach it to a bug report. The tool then stops a Run that is still going without a Report, removes the Run's containers, networks and volumes, its temporary folder and the report folder it created (a folder that holds nothing but the marker), and exits with 3, never with 1: exit code 1 is left to Gates. The cleanup of an internal error has 60 seconds. What it could not remove is listed in the last lines of stderr with the `docker` command that removes it by the Run's label. A failure inside one Check's execution does not end the Run: that execution is reported as `tool_error` with reason code `internal_error`.

When several apply, 3 wins over 1, 1 over 2, and 2 over 0. The Benchmark Verdict never changes the exit code. Codes 1 and 2 differ so that a CI job can let incomplete Runs pass and still fail on Gates.

Exit code 1 means that something the service runs is broken. The Gate column of the [Check table](#what-gets-checked) says which Findings can fail a Run. A Run whose only errors are in API descriptions, JSON Schema files, pipeline and deployment files, or in lint rules for Test code exits with 0, or with 2 when a Check did not complete.

## What projects are supported

js-prueffactory targets Node.js backend services that use npm and Mocha or `node:test`. Anything else is detected and reported as `unsupported` with a reason, and the Run exits with 2. Nothing is skipped silently.

| Supported | Reported as `unsupported` |
|---|---|
| Node 22, 24 and 26 | other Node majors |
| npm with `package-lock.json` v2 or v3, or `npm-shrinkwrap.json` | pnpm, Yarn, Bun, Deno, and every member of an npm, Yarn or pnpm workspace |
| Mocha 9 to 12, `node:test`, test scripts that chain them with `&&` | Jest, Vitest, other runners, test scripts that are shell commands |
| plain JavaScript, CommonJS and ESM | packages that need a build step: Babel, a bundler, or `tsc` that emits output |
| TypeScript files inside a JavaScript package | TypeScript projects and frontends that need a build |
| compose Services of the families Valkey, Redis, Postgres, MySQL, MariaDB, MongoDB and RabbitMQ | the app's own compose service, services with a `build:` section, private or unknown images |

Also not supported: more than one Node version per package, registry credentials, and SARIF, JUnit or HTML output. The tool uses the project's own `.npmrc` as it is, so a private registry must allow anonymous reads. Otherwise the install is `blocked` with the reason code `missing_registry_credentials`. A registry answers 404, not 401, for a private package when the request carries no credentials, so a 404 reads `blocked` too when the package is scoped, or when the registry that answered, the project's `.npmrc` or the `resolved` address in the lockfile for the package is not the public npm registry. A 404 for an unscoped package of the public registry, and ETARGET, stay the Gate `version-not-found`, so a mistyped public package name is still a defect. The cost: a scoped public package that does not exist reads `blocked` too.

### Packages and Node versions

Every `package.json` outside `node_modules`, Test data and Build output is a package with its own install, Context and Suites. Its package manager comes from its lockfiles and its `packageManager` field. A member of a workspace is `unsupported` and the reason names the workspace's package manager ("member of the Yarn workspace of …"). A package is a member of a pnpm workspace when the `pnpm-workspace.yaml` of an enclosing folder names it in `packages`, or when its `package.json` has a `workspace:` dependency; one of an npm or Yarn workspace when the `workspaces` field of an enclosing package names it. A `pnpm-workspace.yaml` that is not valid YAML or has no list of globs in `packages` names nothing. A package outside the globs, with its own npm lockfile, stays an npm package.

Discovery reads every `package.json` through one function, so the test script, the Node version, the install and the build-step detection always see the same manifest. It reads the file as npm does: a UTF-8 byte order mark is removed, the text must be strict JSON (comments and trailing commas make it unreadable) and the file may be at most 16 MiB. A symbolic link that stays inside the project is followed; one that leaves it is refused. A manifest that cannot be read gives the package the Limitation `package_json_unreadable` with the cause `not_json`, `too_large`, `link_outside_project` or `not_readable`, and its Suite Checks are `unsupported` with that reason, never "no test script".

The first source that answers decides a package's Node version:

1. The last `FROM` line that names the Node image in the Dockerfile of the package's folder. It also decides between Alpine and Debian. The file named `Dockerfile` directly in the package's folder is the one. Without a `Dockerfile` that names Node, the other Dockerfile targets directly in that folder (`Dockerfile.prod`, `app.Dockerfile`) decide when they all name the same major. A Dockerfile in a subfolder, such as `.devcontainer/Dockerfile`, never counts, and neither does the Dockerfile of the folder above a package: a root `Dockerfile` does not decide for a package in `services/api`.
2. `.nvmrc`, then `.node-version`. The nearest file counts: the one in the package's folder, or else the one in the closest folder above it inside the project. A root `.nvmrc` therefore decides for a package in a subfolder that has none of its own.
3. The highest supported major that satisfies `engines.node`.
4. Node 24.

What the tool understands in these sources:

- A `FROM` line is read with the defaults of the `ARG` instructions before the first `FROM` filled in (`ARG NODE_VERSION=22` and `FROM node:${NODE_VERSION}` is Node 22; `$NAME`, `${NAME}`, `${NAME:-default}` and `${NAME-default}` are read). An `ARG` after a `FROM` belongs to its stage and fills no later `FROM`.
- An image is the Node image when the last element of its path is `node`, whatever registry or path stands before it (`registry.example.com/proxy/node:22-alpine`, `public.ecr.aws/docker/library/node:22`).
- The tags `lts`, `current` and `latest` and the codename of an LTS line (`jod`, `krypton`, ...) stand for a major, each with an optional suffix (`lts-alpine`, `jod-slim`); a tag with a version (`22`, `22.3.1-alpine3.20`) names its major. The same table, in [`internal/toolset/node.ts`](internal/toolset/node.ts) beside the Node images, serves `lts/<codename>`, `lts/*`, `node`, `stable` and `latest` in `.nvmrc` and `.node-version`. A name of an older line, such as `lts/hydrogen`, is understood, and its major is `unsupported` like any other major outside 22, 24 and 26.
- When a source declares a version the tool does not understand (a tag from an `ARG` without a value, a name that is in no table, a value that is no version), the Context gets the Limitation `node_version_not_understood`. Its message names the file, the value as the file gives it (a value with unusual characters is replaced by a placeholder) and the source that decided instead. The Dockerfiles of one folder that name different majors, without a `Dockerfile` among them, leave the decision to the next source in the same way, and the Limitation names them. A source after the one that decided is not read for this; `not_checked_versions` lists what it declares.

Without a Dockerfile, the package runs in the full Debian `node:<major>` image, which includes `git`, Python and build tools.

### How the project's tests run

The tool reads `scripts.test` from `package.json` and runs the same runner with the same arguments. Without a test script, a `.mocharc.*` file or a `mocha` key in `package.json` means Mocha with that config.

The tool runs the `test` script only. A package with no usable `test` script (none, or npm's placeholder) and no Mocha config is searched for a runner in three more places: the runner word of every other script, the config files of the named runners (`jest.config.*`, `vitest.config.*`, `ava.config.*`, `karma.conf.*`, `playwright.config.*`, `cypress.config.*`, `jasmine.json`, `.taprc`) and the `jest` key of `package.json`. A runner found there makes `tests.existing` `unsupported`, and the other Checks that need a test command show the same state and reason. For Jest, Vitest or another runner the tool does not run, the reason code is `test_runner_unsupported` and the reason names the runner and the place, for example "Jest, in the script test:unit". For Mocha or `node --test` in a script other than `test`, the reason code is `test_script_missing`, and the reason says that the tool runs the `test` script only and names every script that holds a runner. The tool runs none of these scripts. A package with a usable `test` script is read as before, whatever its other scripts hold; a package with no runner anywhere stays `not_applicable`.

- `mocha …` and `node --test …` are recognized, also behind `VAR=value`, `cross-env`, `c8` or `nyc`. Mocha is also recognized when the step starts it with `npx mocha`, `npx --no-install mocha`, `npm exec mocha` (`npx` and `npm exec` skip a closed set of their options: `--no-install`, `--no`, `--yes`, `-y`, `--quiet`, `-q`, `--silent`, `--prefer-offline`, `--offline`, `--ignore-existing`, and a lone `--`; any other option, such as `-p`, leaves the step unsupported), with a path (`./node_modules/.bin/mocha`) or with `node` and Mocha's own start file as the first word after `node` (`node node_modules/mocha/bin/mocha.js`; an option of `node` in front of the file makes the step unsupported). The arguments after Mocha become the Suite's arguments. A `node` step is `node:test` only when `--test` stands before the first word that is not an option (`node --import ./setup.mjs --test` is; `node test/run.js --test` runs a script of the project, so the step is unsupported).
- What stands between a wrapper (`c8`, `nyc`) and the runner is read, not dropped. The tool skips the options of the wrapper from a closed table (with or without a value, such as `--reporter lcov`), takes `VAR=value` and `cross-env` assignments into the Suite's environment (`c8 cross-env NODE_ENV=test mocha` runs with `NODE_ENV=test`, as the script does), and follows `npm run <script>` as a step (`nyc npm run mocha` runs the script `mocha` with its arguments). The wrapper itself is not run: `tests.existing` notes it and `tests.coverage` measures Coverage. An option of the wrapper that is not in the table, or any other word between wrapper and runner, makes `tests.existing` `unsupported`, and the reason names the word.
- A chain joined by `&&`, including `npm run <script>` steps up to 5 levels deep, becomes one Suite per runner step. Every Suite runs, even after an earlier one fails, each in its own container with fresh Services. A step that runs `eslint` or `biome` is left to `lint.existing`. A step that only checks is left out too: `tsc` with `--noEmit` (the type Checks cover the types), `prettier` with `--check`, `-c`, `--list-different` or `-l`. Each left-out step is a Limitation `test_step_left_out` of `tests.existing`, and `list-checks` shows it with its kind (`lint`, `type-check`, `format-check`). A `tsc` without `--noEmit`, or with `--build`, `--watch` or `--noEmit false`, and a `prettier` that writes (`--write`, `-w`) or has no check option write files or never end, so the step makes `tests.existing` `unsupported`.
- Shell scripts, `||`, `;`, pipes, Jest, `pre` and `post` scripts and workspace options make `tests.existing` `unsupported`. The reason names the refused step.
- Two limits keep a generated script from stalling the tool. A script with more than 200 steps makes `tests.existing` `unsupported` with the reason "the test script has more than 200 steps". A test file pattern with brace groups (`test/{a,b}/{c,d}.js`) is expanded up to 1,024 patterns. Beyond that the pattern names no file, the Suite still runs with the arguments as written, the default rules for Test code still apply, and the Report holds the Limitation `test_file_patterns_too_complex` ("the test file patterns of a test script expand to more than 1,024 patterns and were not used to find test files"). `list-checks` shows it in its table "Limitations of Discovery".

The tool changes a few things and lists each change in the Report. Mocha and `node:test` run with the tool's own reporters, which write every event to a file so results survive a crash. Mocha's `bail` and `dry-run` are switched off, whether the test script or a Mocha config file sets them: `bail` would hide the tests after the first failure, and `dry-run` would report every test as passed without running it, so a Pass rate of 100 always means that the tests ran. The Limitation `test_command_override` names each of them. For Coverage the runner's container gets the Node switch `NODE_V8_COVERAGE`, so that Node writes the raw V8 coverage into one folder when a process ends by itself; no c8 runs around the runner, so the time between the runner's end and the end of the process is spent by your process alone, and one `c8 report` container over the raw coverage of all Suites turns it into the percentages afterwards. In the `tests.coverage` execution `tool` names c8, the tool that builds the report, but its `exit_code` is the exit code of the test runner of the package's first Suite, not of `c8 report`: no c8 wraps the runner, so the run has no exit code of c8's own. A Suite that ran into its time limit or was cancelled has no coverage numbers, never 0 %. A Mocha process that is still running 30 seconds after the last test is ended by the tool's reporter, which exits with the runner's own exit code, so that Node writes its coverage data and `tests.coverage` has real numbers. If the process blocks its own exit, the tool stops the container 10 seconds later. Either way `runtime.warnings` reports what kept the process alive (the Finding `process-did-not-exit`, and the Limitation `process_stopped_after_grace` when `runtime.warnings` is not selected).

A `node:test` file that keeps a handle open, such as a server, keeps its process alive after its tests, and `node --test` waits for that process. The tool's reporter for `node:test` therefore watches the events itself: when every test the runner announced has finished, the process of at least one test file is still alive and no event has arrived for 30 seconds, it writes its end event and the end marker, and the host stops the container when the end marker is 40 seconds old (the grace period every end marker gets). A test that is still running, and a test file that has announced no test yet because its import is slow, hold the stop back, so it never cuts a test. The Suite stays `completed` with all its results, including those of the files that run after the one that stays alive, and the Finding `process-did-not-exit` names the test files whose process was still alive. Node writes coverage data only when a process ends by itself, so the Coverage of such a Suite reads as not measured (`coverage_not_written`).

**The events and the way the process ended must agree.** `tests.existing` decides the state of a Suite from two things: the events that the reporter recorded and how the test process ended. A runner that says "one test failed" while no failure was recorded never reads as a pass:

| Events | Process | Result |
|---|---|---|
| ended, a failure is recorded | any exit code | `completed`; the failures are Gates |
| ended, no failure recorded | ended itself with exit code 0 | `completed` |
| ended, no failure recorded | ended itself with another exit code | `partial` with the reason code `test_results_incomplete`, no Pass rate, and the Gate `test-failures-not-recorded` |
| started, not ended; every announced test has a result and none failed (Mocha only) | ended itself with exit code 0 | `completed` with the Limitation `test_process_exited_early` |
| started, not ended; anything else | any | the Gate `test-run-aborted` |

The Gate `test-failures-not-recorded` is titled "The test run failed, but no failing test was recorded". Its message states the exit code and that results were lost, for example because test code replaced the file system or the process crashed after the last test. Its Evidence is the tail of the command log, and its location is the package's manifest. The tests without a result stay `never_run`. A process that ends itself with exit code 0 before the runner reports its end, as a root `after` hook that calls `process.exit(0)` does, is not an aborted run when every announced test had passed. This holds for Mocha, which announces every test before the first one runs, and not in its parallel mode. `node:test` announces a test when it reaches it, so a `node --test` process that ends itself before the end event may have left tests that were never announced: it keeps the Gate `test-run-aborted`. The Limitation `test_process_exited_early` says that open resources are not known for that run. "Ended itself" excludes every stop by the tool: the stop 30 seconds after the last test, the time limit of the Suite and a kill for the memory limit keep the handling described elsewhere in this guide. No c8 runs around the runner, so the container's exit code is the runner's own, and the tool's c8 configuration sets no threshold, so the c8 report step never ends non-zero for a green run.

**Which runs count.** `tests.flaky` and `runtime.unhandled-rejections` compare a Suite's first run with its Repeat runs. A run counts only when its events ended and the agreement rule calls it `completed`, or when its process ended itself with exit code 0 after every announced test had passed (the Limitation `test_process_exited_early`). Any other run is left out: no outcome of it is compared, and a test without a result in it is never read as failed, so no test is called flaky because a process died. A run is left out when it ran out of memory, when its process died before the run ended, when its events ended without a failure while the process exited by itself with a failure code (`test_results_incomplete`) and when it ran into its time limit. A left-out run makes the Check `partial` with the reason code `repeat_run_incomplete`, and the reason names the Suite, the run and the cause. A test is flaky when its outcome differs between at least two runs that count; with one run left out the other two are still compared, and with only one run left no Finding is made. The Repeat runs of `tests.flaky` use the runner's own command and flags, as the first run does: no run has a c8 wrapper. When `tests.coverage` is selected, every run, the Repeat runs and the strict run included, has the Node switch `NODE_V8_COVERAGE`, so that a test that fails only while V8 collects coverage is not called flaky; a Repeat run writes its raw coverage into a folder inside its own container and mounts no coverage volume, so the Coverage of the package is the first run's alone. The sentence "Every run used the same Working copy and fresh Services" in a Finding holds. The strict run of `runtime.unhandled-rejections` has its own flag, and has no c8 wrapper and none of the warning flags of `runtime.warnings`; its Findings say so.

A test that the runner reports without a test file, such as one that a Mocha root hook adds to the root suite while the Suite runs, counts in the results of the Suite but is in no row of the Inventory's list of test files, because a row needs a file name. The Report holds the Limitation `test_file_unknown` with the number of such tests, and the per-file counts of the Benchmark do not include them.

**The re-run command of a failing test.** Every test Finding of `tests.existing`, `tests.flaky` and `runtime.unhandled-rejections` has `reproduction.test.native_command`, the project's own command for that test, and `native_command_scope` with what the command runs: `test`, `parent_test` or `file`. A Mocha config file that sets `grep`, `invert` or `dry-run` is overridden in the command (`--grep` for the title, `--no-invert`, `--no-dry-run`), so that the command runs the test and does not pass without running it. An exit code of 0 from the command then means that what it ran passes, and `report.md` says so next to the command when the scope is not `test`.

| `native_command_scope` | The command runs | When |
|---|---|---|
| `test` | the one test | A Mocha test (`--fgrep` with the title) and a `node:test` test that has no test around it, also one inside a `describe` block (`--test-name-pattern` with the full title between `^` and `$`). |
| `parent_test` | the outermost test around a subtest, with all its subtests | A `node:test` subtest (a test made with `t.test()`). No name pattern selects one subtest: a top level test whose name does not match is skipped with everything in it, and one that matches runs all its subtests. `internal/checks/node_test_patterns.test.ts` records this for the Node that runs the tests, and its Docker twin for every Node major the tool runs projects on. The command fails while the subtest fails. |
| `file` | the whole test file | Two tests of a file have one full title, or the test around a subtest has a namesake, so no name selects one test. The command has no name filter, and so it is also the command of a failed hook. |

A `node:test` test that fails only because a subtest failed has no Finding of its own, so one defect is one Gate: its test case stays `failed` and the Pass rate counts it as before, and the failing subtest carries the Gate. A test that also fails for a reason of its own, such as code after its subtests that throws, keeps its Finding.

### Services

The tool reads the compose files in the project root. A service whose image belongs to a supported family starts empty, at a pinned version, under its compose service name, so tests that expect `REDIS_HOST=redis` work unchanged. Each Suite gets its own fresh Services. `${...}` in a compose value is answered from the project's `.env` file and the defaults in the value, never from the host; a value that nests `${...}` deeper than 32 levels counts as a variable nothing answers.

The tool reads the compose files the way `docker compose` loads them when it gets no file flag. The base file is the first that exists of `compose.yaml`, `compose.yml`, `docker-compose.yaml` and `docker-compose.yml`; its override file, the same name with `.override` before the extension (`compose.override.yaml`), is layered over it. Together they are the base pair, and they decide everything about a Service: its image, its `environment`, its `command`. Another root file named `compose.<name>.<ext>` or `docker-compose.<name>.<ext>` (`docker-compose.test.yml`) only adds the Services that the base pair does not define and changes none that it does; of two such files, the first in name order defines a Service they both name. This is a decision of the tool, not of `docker compose`, which would ignore those files: projects that keep their test Services in `docker-compose.test.yml` would otherwise lose them. A file that only starts with `compose` (`composer.yaml`, `compose-notes.yml`) is no compose file, and neither is a compose file in a subfolder. `list-checks` and `report.json` show for each Service the file whose definition the Run uses (`file` in `list-checks`, `compose_file` in the Report) and the other files that also name it (`also_defined_in`, `other_compose_files`). A compose-named file that contributed nothing is named in the Limitation `compose_files_not_used`: a second base file name such as a stale `docker-compose.yml` next to `compose.yaml`, an override file that names no service, or a file that adds no Service. The files that decide nothing, and the root files that only start with `compose`, still count for the redaction of secrets in their `environment` sections.

A name or a value in a Service's `environment` that holds a NUL byte cannot be handed to a container. Discovery rejects it: that one Service is not started, `list-checks` shows it as not started with the reason code `service_environment_invalid` and the names of the variables (never their values), and the Report adds a Limitation with the same code. The other Services start. A Suite whose package names the broken Service as a host (the search below) is blocked with the reason code `service_environment_invalid`, as a Suite is for a variable that nothing answers; every other Suite runs.

Other compose services are not started. When a Suite seems to need one, because env files or Test code name it as a host or a test fails with a lookup or connection error for it, the Report adds the Limitation `service_not_started`. That Suite's test failures are then not Gates, `tests.existing` is `partial`, and the exit code is 2 unless another Gate fires. A marked Suite in which no test and no hook failed has nothing to excuse: it is `completed`, it has its Pass rate, and its Limitation stays and says that no test or hook of the Suite failed. Only a Suite with a failed test or hook makes `tests.existing` `partial`; a package with several Suites is `partial` when any marked Suite has a failure, and the reason names only those Suites.

An **Init service** is a compose service that prepares a Service the Run does start, for example by creating its schema with the project's own image before the tests. The Run does not start it, so tests that need what it prepares fail for a reason of the Run and not of the project. `list-checks` shows which compose services the Run starts and which it does not. For every service the Run does not start it shows the class of its command, and for an Init service the Service it prepares and the evidence, in the table and in the JSON form (`class` and `evidence`).

A compose service is an Init service when all of this holds:

1. The Run does not start it, it `depends_on` a Service the Run does start, and its image is the project's own: the service has a `build:` section, or it names the image of a service that has one or of the service that runs the application, or its command is `npm run <script>` or `node <file>` of a package of the project.
2. Its command is none of the three excluded classes. An excluded class wins over any evidence.
3. There is evidence that its command ends by itself, at least one of:
   - `completed_successfully`: another compose service waits for it with the `depends_on` condition `service_completed_successfully`;
   - `script_name`: its command is `npm run <script>` and a segment of the script name, split at `:`, `-` and `_`, is `migrate`, `migration`, `migrations`, `seed`, `seeds`, `setup`, `init`, `bootstrap`, `provision`, `fixtures` or `schema`, or the first segment is `db`;
   - `file_name`: its command is `node <file>` and the file's base name or one of its folders has such a segment;
   - `migration_tool`: the text of the npm script starts the command line program of knex, Sequelize, Prisma, TypeORM, node-pg-migrate, db-migrate or migrate-mongo.

The excluded classes, with the words `list-checks` shows:

- `application`: `npm start` whether or not the package has a start script, an npm script whose first segment is `start`, `serve`, `dev`, `watch` or `worker` (`start:prod` and `worker-email` too), `node .`, `node <folder>`, `node <file without extension>`, `node --watch`, the package's main file or the file its start script runs, and a service with a `build:` section and no command.
- `test_runner`: `npm test`, `npm run test` and an npm script whose first segment is `test`.
- `not_classified`: every command the tool does not read as `npm run <script>` or `node <file>`, among them `sh -c` lines, shell scripts, entrypoint scripts, wait wrappers, `nodemon`, `pm2`, `yarn`, `pnpm` and a service without a command that only names the image of another service. The most common compose shape, `app` with `build: .`, a `nodemon` command and `depends_on: [db]`, is therefore no Init service.

Two more classes appear in the listing: `no_evidence` for a readable command with no evidence that it ends by itself (for example `npm run prepare-data`), and `no_preparation` for a command with evidence of a service that prepares no started Service or whose image is not the project's own. Neither marks anything: failing tests stay Gates. A real Init service with another name is missed this way, and its tests fail as Gates; the evidence lists are closed on purpose, so that a server is never taken for a preparation step.

When the Run does not start an Init service, the Suites that may use the Service it prepares are marked, and they behave like Suites marked `service_not_started`. These are the Suites of every package whose env files or Test code name the prepared Service as a host (the same search as for `service_not_started`, which also reads a host behind credentials such as `postgres://user:secret@postgres:5432/db`), or, when no package does, every Suite of every package, since every Suite gets every Service the Run starts. In a marked Suite:

- failed tests and hooks are not Gates: they are `suspected` Findings with a note that names the Init service;
- `tests.existing` is `partial` when a test or a hook of the Suite failed, so in `benchmark` mode the Pass rate is `unknown`, and the exit code is 2 unless another Gate fires; when no test and no hook failed, the Suite is `completed`, has its Pass rate, and the Limitation says that nothing failed;
- the Findings of `runtime.warnings`, `runtime.unhandled-rejections` and `tests.flaky` from that Suite carry the same note;
- the Limitation `init_service_not_started` names the Init service, its command and the Service it prepares.

A service that might prepare a Service while the tool could not tell is named in the Report. When a compose service the Run does not start has the project's own image, `depends_on` a Service the Run starts, and is either `not_classified` or has a readable command without evidence (`no_evidence`), the Report has one Limitation `possible_init_service` for it, once per service however many packages the project has: "The compose service <name> may prepare the Service <name>, but its command gives no sign that it ends by itself, so it was not treated as an Init service." Such a service marks nothing, and failing tests stay Gates. A service of the class `application` or `test_runner` gets no such Limitation: the tool classified it, and the usual app service would otherwise put a Limitation into nearly every Report. If the service does prepare a Service, the tests that need what it prepares fail as Gates in this build, because the Run does not run the preparation and no setting names its script yet; read those failures with that in mind. If it prepares nothing, ignore the Limitation.

**What counts as naming a service as a host.** A package is marked only for evidence that it uses the service's name as a host. There are four kinds:

1. a URL host `://name`, with or without credentials, in an env file (`.env`, `.env.*`, `*.env`) or in Test code, such as `postgres://user:secret@db:5432/app`;
2. a line of an env file whose value is the name or `name:<port>` and whose variable name ends in `HOST`, `HOSTNAME`, `ADDR`, `ADDRESS`, `SERVER`, `ENDPOINT`, `URL` or `URI` (`REDIS_HOST=cache`, `DB_ADDR=db:5432`);
3. a line of an env file whose value is `name:<port>`, under any variable name (`QUEUE=broker:5672`);
4. a failed test or hook whose error is a lookup or connection error that names the host: `ENOTFOUND` or `EAI_AGAIN` with the name as the looked-up host (`getaddrinfo ENOTFOUND search`), or `ECONNREFUSED`, `EHOSTUNREACH` or `ETIMEDOUT` with the name as the address (`connect ECONNREFUSED search:9200`).

A value that only equals the name under another variable is no evidence: `POSTGRES_USER=app` next to a compose service `app`, or `NODE_ENV=test` next to a service `test`, marks nothing. Neither does a path segment in a stack trace (a folder `app/`), a name in a comment line, or a longer name that starts the same way. Without evidence the failing tests of the Suite stay Gates. `list-checks` shows the evidence before a Run: in the table of compose services (`Used as a host by package ... (file line N)`) and in the JSON form as `used_as_host`, one entry per package with the file and line of the first evidence, for every service the Run does not start.

`report.md` lists the Init service with the Services, as not started, with the Service it prepares. A one-off compose service that does not `depends_on` a Service the Run starts is no Init service and marks nothing. A test that fails for another reason in an unmarked Suite stays a Gate.

### File classes

Every file belongs to one class. The class decides which Checks look at it and how strictly.

| Class | Which files | Effect |
|---|---|---|
| Test data | paths with a folder named `fixtures`, `__fixtures__`, `testdata` or `__mocks__` | Parse errors are notes. Secrets are reported but marked "in test data". Left out of Coverage, metrics and duplication. |
| Test code | files the project's test runner loads, and folders named `test`, `tests`, `__tests__` or `spec` | Linted with test-runner globals. Left out of Coverage and quality metrics. Findings are marked `in_test_code`. |
| Build output | `dist/`, `build/`, `coverage/`, `*.min.js` | Examined only by `security.secrets` and `quality.size`. Every other Check leaves it out, the Checks of Dockerfiles, shell scripts, API descriptions and JSON Schema files among them. The table is [`file_class_table.ts`](internal/checks/file_class_table.ts). |
| Documentation | files with the extension `.md`, `.mdx`, `.markdown`, `.rst`, `.adoc` or `.txt`, wherever they are, and every file below a folder named `docs` or `doc` that is not JavaScript or TypeScript | Examined by the Checks of description and data files (secrets, JSON and YAML, API descriptions, JSON Schema), but a Finding there is never a Gate. Its errors keep severity `error`. Findings are marked `in_documentation`. `quality.size` counts its lines as a class of its own. JavaScript and TypeScript files below `docs/` stay Source code, so a runnable example is still linted and type-checked. |
| Source code | everything else | Checked fully. |

When a file fits several classes, the first of these wins: Test data, Build output, Documentation, Test code, Source code. A broken fixture under `fixtures/docs/` stays Test data, a Markdown file under `dist/` stays Build output, and a Markdown file in a `test` folder is Documentation, because no runner loads it. After the install, the tool asks the project's own Mocha which files it loads, so a spec next to the code counts as Test code and a Source file with a test-like name stays Source code. Only Source code moves to Test code this way: Documentation never does.

## What gets checked

Run `list-checks` for the Catalog and what applies to a project. The Gate column says when a Check can fail the Run. Checks marked "native" run in the tool's own process and need no container. Every other tool runs in its own pinned image.

| Check | What it finds | Tool | Gate |
|---|---|---|---|
| `package.manifest` | `package.json` and lockfile that don't parse or disagree. The Check judges the lockfile as `npm ci` does: a dependency is missing only when the lockfile installs nothing for it, and a semver range is a Gate only when the locked version does not satisfy it (decided by npm's own `semver` package; a dist-tag such as `latest` is satisfied by any locked version, as npm treats it). An alias `npm:<name>@<range>` is judged by its target: a Gate only when the locked package has another name or its version does not satisfy the range. What the lockfile's root entry records does not matter for these. For a git, URL or file specifier, and for a range over 256 bytes, the tool cannot tell whether the lockfile still fits: when the root entry records another specifier (or none), the Finding is the warning `lockfile-specifier-changed`, no Gate, and its message says that `npm ci` may or may not accept the lockfile. A range over 256 bytes whose record is the same is no Finding at all, so the Report holds one Limitation `lockfile_range_not_judged` per package that says how many dependencies were not judged. A missing lockfile is a warning. A dependency name or range appears in a message only when it looks like one; otherwise a placeholder stands there and the real text is untrusted Evidence. | native | broken or inconsistent |
| `package.install` | Failures of `npm ci --ignore-scripts`, or of `npm install --ignore-scripts` without a lockfile, and of the lifecycle scripts that run afterwards. The reason comes from npm's closing error block, the last block of npm error lines on stderr, which npm writes itself after every script ended. What a script printed, and everything on stdout, decides nothing: a failing script of the project is always the Gate `lifecycle-script-failed`, whatever it prints, even a line that looks like npm's error code. A failing script of a dependency (npm names a folder below `node_modules`) is judged by the lines it printed in npm's block: a message of a missing build tool from a closed list (no Python for `node-gyp`, no `make`, no C or C++ compiler) makes the install `unsupported` with the reason code `native_build_tools_missing`, because the Run's image has no native build tools; a connection error code (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED` and the like) makes it an `infrastructure_error` with the reason code `dependency_download_failed`; any other failure is the Gate `lifecycle-script-failed`, and its message names the dependency. A refusal of a registry (`E401`, `E403`) makes the install `blocked` with the reason code `missing_registry_credentials`, and so does an `E404` for a scoped package or from a registry other than the public one (see "Not supported" above); `E404` for an unscoped package of the public registry and `ETARGET` are the Gate `version-not-found`. Out of memory is checked first and is a problem of the Run. The message names the npm error code and quotes a failing script as a code span of at most 200 bytes (for a script of the root package that npm does not print, it names the event, such as `preinstall`); npm's lines, the script and its output are untrusted Evidence. Reasons hold the reason code's words and no text of npm. | npm | failure caused by the project |
| `package.install-scripts` | Dependencies with install scripts | native | no |
| `deps.tree` | Problems of the installed tree that `npm ls` reports. A problem is filed under the word npm puts before the first colon of its line, never under a package name: `missing` is `deps-missing`, `invalid` is `deps-invalid`, `extraneous` is `deps-extraneous`, and npm 6's `peer dep missing` is `deps-peer-conflict`; any other word is `deps-problem`. npm 11 marks a peer problem nowhere: a missing or conflicting peer dependency is a `missing` or `invalid` line like any other dependency. | `npm ls` | no |
| `deps.engines` | Node APIs and syntax the package's Node version lacks or deprecates | eslint-plugin-n | no |
| `deps.outdated` | How far direct dependencies are behind `latest`, in versions and libyears. A registry answer counts only for the locked version: the registry must list it with the integrity hash of the lockfile, whatever the host, so a package of a private host that shares its name with a public one is unknown and a lockfile written through a mirror keeps its answers. A package whose registry setting in `.npmrc` is no `http` or `https` URL is unknown too, and the Limitation names each cause. A local package (see `security.integrity`) is not looked up in the registry and is not listed as unknown | registry data | no |
| `deps.deprecated` | Locked versions their authors marked deprecated. A registry answer counts only for the locked version, by its integrity hash (see `deps.outdated`); a package the registry does not list as locked is unknown, with a Limitation that says why. A local package (see `security.integrity`) is not looked up in the registry and is not listed as unknown | registry data | no |
| `sbom.generate` | A CycloneDX SBOM of the locked dependencies, as an artifact | `npm sbom` | no |
| `syntax.parse` | `.js`, `.cjs` and `.mjs` files that don't parse on the package's Node version. It checks as many files at a time as its container has CPUs and writes one result per file as it goes: when the Check's time limit or the Budget ends, it reports what it checked and ends `partial` with the Limitation `files_not_checked` ("N of M files were not checked before the time limit"). A Finding on a line longer than 64 KiB keeps Node's message; its Evidence is cut around the error column to 4 KiB. V8 draws no caret beyond about column 1,000 of a line, so the column of such an error is 0. | `node --check` | yes |
| `artifacts.structured` | JSON (`.json` and `.jsonc`) and YAML files that don't parse; a Gate except in Test data (a note) and Documentation (an error without a Gate). A JSON file is strict unless [the table of JSON files with comments](internal/checks/json_comments.ts) says its reader accepts comments, or comments and trailing commas (for example `tsconfig.json`, `.vscode/` files and `.mocharc.json`); each entry of the table cites that reader's documentation or source. A `.jsonc` file may hold comments and trailing commas, except `.mocharc.jsonc`, which Mocha reads with `strip-json-comments` and which may hold comments only; a broken one is still a Gate with its line and column. A file that may hold comments but not trailing commas keeps the Gate for a trailing comma, and the message says so. A tool configuration file that the table does not name (a file whose name starts with a dot or ends in `rc.json` or `.config.json`, or that lies in a folder whose name starts with a dot) and that is valid JSON only without its comments is the warning `json-with-comments` (a note in Test data), no Gate: the file is valid JSON only without its comments, and the tool does not know whether that tool's reader accepts them; it does not lower the Structured files part. With a trailing comma or any other defect left after the comments are removed it keeps the Gate. `package.json` and lockfiles are always strict | native | yes |
| `schema.compile` | JSON Schema files that don't compile | Ajv | no |
| `api.lint` | Invalid OpenAPI and Swagger files. Errors come only from rules the specification requires: a rule of Redocly's `spec` ruleset is an error only where a MUST, MUST NOT, REQUIRED or SHALL sentence of the OpenAPI or Swagger text demands what it checks, and every other rule is a warning, as is a field that the specification does not list. The Benchmark's OpenAPI part does not count warnings. A file of OpenAPI 3.0 or Swagger 2.0 whose `paths` is missing or null, a field those versions require, is a template or a fragment of a larger description and is linted as one: Redocly reads a copy whose `paths` is an empty map, every other line of it stays where it was, and the Limitation `openapi_fragment` names the file and says that the `paths` requirement was not checked. An empty `paths` map is valid and no fragment, and OpenAPI 3.1 and later do not require `paths`, so they get no copy. [`redocly.yaml`](internal/checks/config/redocly.yaml) quotes the sentence next to each rule. A file whose YAML or JSON Redocly cannot parse while the tool's own parser accepts it is a `redocly-parse-error` warning at the position Redocly names, and the Check stays `completed`. | Redocly CLI | no |
| `repository.dockerfile` | Dockerfile problems. A file is a Dockerfile when it is named `Dockerfile` or `Containerfile`, one of those names followed by `.`, `-` or `_` and a suffix (`Dockerfile.prod`, `Dockerfile-dev`, `Dockerfile_prod`), or ends in `.dockerfile`, and its first instruction, after comments, parser directives and `ARG` lines, is `FROM`. A name whose suffix marks another kind of file (`dockerignore`, `md`, `txt`, `bak`, `orig`, `tmp`, `swp`, `j2`, `tmpl`, `tpl`, `erb`, `in`) is no Dockerfile, and neither is a file in Test data or Build output. The tool reads the first 64 KiB of such a file to find its first instruction | hadolint | no |
| `repository.shell` | Shell script problems. A `.sh` or `.bash` file is a script unless its shebang names an interpreter ShellCheck does not read (`zsh`, `fish`, `node`, `python` and others); a file with another name, or none, is a script when its shebang names `sh`, `bash`, `dash` or `ksh`, directly or through `env`. A file in Test data or Build output is not examined | ShellCheck | no |
| `repository.helm` | Helm charts that fail to lint or render. A chart with `type: library` is linted and not rendered, because it cannot be installed. A chart in the `charts` folder of another chart of the project is neither linted nor rendered on its own, because the parent renders it. A chart is rendered with its default values and with each `values*.yaml` file of its folder (not `values.schema.yaml`); the Limitation `helm_values_files_not_rendered` counts the values files that no render used (`values*.yml` files of the chart folder and files of its `ci` folder whose name holds `values`) | Helm | no |
| `repository.gitlab-ci` | `.gitlab-ci.yml` and local includes against the GitLab CI schema that editors use (a Finding of `gitlab-ci.schema` says that a file does not match that schema, not that GitLab rejects it), broken job and stage references. It reads every YAML document of a file: when the first document's only top-level key is `spec` and a second document exists, the first is the header and the second is the pipeline configuration, in the main file and in a local include alike, and a Finding in the second document is at its line of the file. The header is not checked against the editor schema, which is wrong for inputs without a `type`; the Check verifies only that `spec.inputs` is a mapping. Inputs are not resolved: in a file with a header, a value that holds `$[[` is not checked against the schema, and the Limitation `gitlab_ci_inputs_not_resolved` names the file once. Any further document, or a first document that is no header while more follow, is not read, and the Limitation `gitlab_ci_documents_ignored` names the file and the number of documents | native | no |
| `repository.kubernetes` | Invalid resources in plain manifests and rendered Helm charts. Files that cannot stand alone are left out: the patches and components that a `kustomization.yaml` or `kustomization.yml` names (under `patches`, `patchesStrategicMerge`, `patchesJson6902` and `components`, paths relative to that file; the Limitation `kustomize_patches_not_validated` names the ones that would have been validated, at most 20 and then "and N more"), the kustomization files themselves, and a chart's own files (`Chart.yaml`, `Chart.lock`, `values*.yaml` and `values*.yml`, `values.schema.*` and every file below the chart's `ci` folder). A path of a kustomization file is only looked up among the project's files: one that is absolute, leaves the project or is a URL names nothing. A library chart and a chart in another chart's `charts` folder are not rendered here either, for the reasons under `repository.helm` | kubeconform | no |
| `repository.compose` | Compose files that `docker compose config` rejects | Docker CLI | no |
| `repository.github-actions` | Problems in `.github/workflows/` | actionlint, zizmor | no |
| `schema.drift` | Committed files that differ from what the project's generator scripts produce | `node` | no |
| `security.secrets` | Leaked credentials in any file | gitleaks | no |
| `security.dependencies` | Known vulnerabilities of the locked versions. A local package (see `security.integrity`) is the project's own code: it is left out of the lockfile that osv-scanner reads and of the comparison with its package list, so a public package of the same name raises no advisory. The Metric `local_packages` counts the folders left out; an entry below `node_modules` is always scanned, whatever it records and whatever a link points at | osv-scanner | no |
| `security.integrity` | Lockfile entries with missing or weak hashes, non-https URLs, unexpected hosts, git and file dependencies. A local package is the project's own code and not a download: an entry whose key is not below a `node_modules` folder (`libs/shared-lib`, `../shared`) or that a link entry points at. It gets no missing-hash warning. A `file:` dependency on a local package is the Finding `dependency-file`, at the dependency's line in `package.json` (the link `node_modules/<name>` names it); a link whose target is no entry of the lockfile gives none. A package in the `node_modules` folder of a local package is downloaded and is checked like any other | native | no |
| `security.patterns` | Insecure code patterns in Source code, such as request data passed to `exec` or `eval` | njsscan, semgrep | no |
| `security.licenses` | License inventory from the lockfile: one Metric `license:<expression>` per license, counting the downloaded packages. Local packages (the project's own folders, see `security.integrity`) are not downloaded and are not counted there: the Metric `local_packages` counts them, and it is there only when the lockfile has one | native | no |
| `tests.existing` | Every Gate is one of: a failing test (`test-failed`), a failing hook (`hook-failed`), a test file that doesn't load (`test-file-load-failed`), a missing runner (`test-runner-not-installed`), a test process that stops before the Suite is finished (`test-run-aborted`), a Mocha run that finds no test file (`no-test-files-found`), a `node --test` run that stops before it runs any test (`test-run-did-not-start`), and a run that failed while no failing test was recorded (`test-failures-not-recorded`) | Mocha, `node --test` | yes |
| `tests.smells` | Committed `.only` (also the option `{ only: true }`), skipped tests, async mistakes. A focused test is found in `node:test` files that load it with `import` or with `require`. It is a Gate when it hides other tests: always in a Mocha Suite, and in a `node:test` Suite only when the Suite's command has `--test-only`. Without the flag it hides nothing and is the warning `focused-test-without-effect`. Each file is judged by the Suite that loads it | eslint-plugin-mocha, a rule of the tool | committed `.only` that hides other tests |
| `tests.coverage` | Line, branch and function Coverage | c8 | no |
| `tests.flaky` | Tests whose outcome differs between runs of every Suite: the first run and two Repeat runs, which have the runner's own command and, when `tests.coverage` is selected, the Node coverage switch like the first run. Only a run that counts is compared (see "Which runs count"). A Suite whose first run ended at its time limit is not run again: the Check ends `partial` with the reason code `suite_not_repeated` and names the Suite, so "no flaky tests" is never claimed for it | Mocha, `node --test` | no |
| `runtime.warnings` | Deprecations, Node warnings and resources left open after the tests | Node flags | no |
| `runtime.unhandled-rejections` | Tests that fail only with `--unhandled-rejections=strict`: one more run of every Suite with that flag of its own, without c8. Only a run that counts is compared (see "Which runs count"). A Suite whose first run ended at its time limit is not run again: the Check ends `partial` with the reason code `suite_not_repeated` and names the Suite | Node flag | no |
| `lint.existing` | The project's own ESLint or Biome config, at its locked version. ESLint counts as configured with a flat `eslint.config.*` or with a legacy config, which is exactly one of `.eslintrc`, `.eslintrc.js`, `.eslintrc.cjs`, `.eslintrc.yaml`, `.eslintrc.yml`, `.eslintrc.json` or the `eslintConfig` key of the package's `package.json`; a file like `.eslintrc.bak` is no config. Both kinds are searched in the package folder, then in each parent folder up to the project root, and a flat config wins over a legacy one. ESLint 9 reads a legacy config only in legacy mode, so when the installed ESLint is major 9, the package has a legacy config and no flat config, and a script of the package that runs `eslint` sets `ESLINT_USE_FLAT_CONFIG=false` (in front of the command, after `cross-env`, in front of an `npm run` that reaches `eslint`, with `npx eslint`; a script that needs a shell for more than `&&` is not read), the Run lints in legacy mode: the container gets that variable and the lint record `linters.json` names it in `override`. The Run reads at most 100,000 words of the steps of a package's scripts for this (see `maxWalkWords` in `internal/checks/eslint_legacy_mode.ts`); a package whose scripts are larger counts as not asking for legacy mode and the Report holds the Limitation `eslint_legacy_mode_not_decided` ("The lint scripts of this package are too large to read completely; whether they ask ESLint for its legacy mode is not decided."). The Gate `eslint-legacy-config` fires only when ESLint says it found no flat config (ESLint 9 or newer), a legacy config exists and legacy mode was not requested; ESLint 10 has no legacy mode and ignores the variable, so with ESLint 10 and only a legacy config the Gate stays, also when the script sets it. A flat config that fails to load is always `eslint-failed` with ESLint's error line, whatever legacy files lie next to it. ESLint writes its JSON result to a file in a folder of the container that the tool owns (`--output-file /jspf-lint/eslint.json`), and the Check reads that file, so a line the project's ESLint configuration prints on stdout, such as a `console.log`, does not hide the results; that output is in the command log `artifacts/lint.existing/<context>/eslint.log`. A result file that is missing or is no JSON list ends the Check `tool_output_unreadable`, with the file kept as `lint-eslint.result.json`. The run passes `--no-error-on-unmatched-pattern`. ESLint's exit code 2 has four causes, told apart by its stderr against a closed list of ESLint's own messages (recorded from ESLint 8, 9 and 10 in `internal/checks/testdata/eslint`): a configuration it cannot load (a syntax error, a plugin or shared config it cannot find, a config that fails validation, a config that throws) is the Gate `eslint-failed`, whose message shows ESLint's error line and not its version line; no file to lint is `completed` with no Finding and the Limitation `lint_no_files`; a rule or parser that crashed while linting a file is `partial` with the reason code `linter_crashed` and the warning `eslint-rule-crashed` (it names the rule and the file; the Findings ESLint wrote before the crash stay); any other text is `tool_error` with the reason code `lint_failed_unrecognized`, no Gate, and the raw output kept as `lint-eslint.stdout.txt` and `lint-eslint.stderr.txt`. Biome's JSON reports of every 2.x version are read; `biome-config-error` comes only from Biome's own diagnostic about its configuration. A Biome error of the internal error category (`internalError/...`) is a crash of the linter and no Finding: the Check ends `partial`, or `tool_error` when Biome printed nothing else, with the reason code `linter_crashed` (see below). The Check also ends `partial` (`findings_cut`) when Biome's report says that it left diagnostics out, and names how many | the project's linter | the project's error level in Source code, a configuration the linter cannot load, a linter missing after the install |
| `lint.correctness` | ESLint core rules of type `problem`, with inline disable comments ignored | ESLint | no |
| `lint.typed` | Floating and misused promises, `await` on non-promises | typescript-eslint | no |
| `quality.suppressions` | Comments that silence a tool, counted by kind and File class in Source code and Test code: `eslint-disable`, `biome-ignore`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `c8 ignore`, `v8 ignore`, `istanbul ignore`, `node:coverage ignore`, `eslint rule off` (a config comment such as `/* eslint no-debugger: "off" */` that sets a rule to `off` or `0`; one that sets `error` or `warn` is none), the two `type-coverage:ignore-line` and `type-coverage:ignore-next-line` comments and the kinds of the other tools (the full list is `suppressionKinds` in `internal/checks/quality_suppressions.ts`). In a JavaScript or TypeScript file (`.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`) a scanner tells comments from string, template and regular expression literals: a directive counts only where a comment starts (or after the leading star of a later line of a block comment, which may span lines), so `"// eslint-disable-line"` in a string counts nothing and a block comment whose second line is `eslint-disable no-console` counts once. Closing forms (`eslint-enable`, `c8 ignore stop`, `biome-ignore-end`, `jscpd:ignore-end`) are not Suppressions. A mistake of the scanner must never hide a Suppression, so it drops a directive in a string or a regular expression only when it is sure of the file: when it had to guess (a string or regular expression that has no closing character at the end of its line, as with an apostrophe in the text of a JSX element, or a slash after a closing brace, which may divide or start a regular expression), the file counts the larger of the scanner's count and the line match's count for each kind. A script that the scanner cannot read to the end (a block comment or template literal that is never closed) and every other file type (shell, Dockerfile, HTML and so on) is read line by line, as before. The scanner is linear in the size of the file. Suppressions in config files are not counted | native | no |
| `types.javascript` | Type errors TypeScript finds through JSDoc and `.d.ts` files | TypeScript | no |
| `types.strictness` | Type coverage of Source code, errors that only strict mode adds. type-coverage's own ignore comments (`type-coverage:ignore-line`, `type-coverage:ignore-next-line`) have no effect on the percentage: a file measures the same with and without them. They are counted as Suppressions by `quality.suppressions` instead | TypeScript, type-coverage | no |
| `quality.unused` | Unused files, exports and dependencies, unresolved imports | Knip | no |
| `modules.cycles` | Circular imports (a module that imports itself is reported too), devDependencies reached from production entry points | dependency-cruiser | no |
| `quality.clones` | Duplicated code | jscpd | no |
| `quality.metrics` | Complexity and length per function in Source code | ESLint, eslint-plugin-sonarjs | no |
| `quality.size` | Lines per File class (Documentation counts as its own class), the largest files | native | no |

The dev-dependency rule of `modules.cycles` reports a devDependency import only in a file that a production entry point reaches. The entry points are the files that `main` (or `index.js`), `exports` and `bin` of `package.json` name, and the files that the start commands run with Node. A start command comes from the `start` script of `package.json` and from the deployment files: the `CMD` and `ENTRYPOINT` of a Dockerfile and the `command` and `args` of Helm values files, Helm templates and Kubernetes manifests. One parser reads all of them. It skips environment assignments and the wrappers `exec`, `tini`, `dumb-init`, `cross-env`, `dotenv`, `nodemon` and `pm2-runtime`, with their options and their `--`. It opens `sh -c`, `bash -c` and chains (`&&`, `||`, `;`, `|`) and reads every `node`, `npm start`, `npm run <script>` and `node --run <script>` step, following the scripts of the package once each. The options of `node` that take a separate value (`--watch-path`, `--env-file`, `--max-http-header-size` and the rest of the table in [`internal/checks/start_command.ts`](internal/checks/start_command.ts)) are skipped with their value. A token counts as the entry file only when it resolves, by the rules Node uses for a main file (the file, the file with `.js`, the folder's `index.js`), to a file that the cruise covers. A token that does not resolve is never replaced by another one. A start command that does not resolve (a missing file, a variable, an npm script that starts no file, a `cd` the parser does not follow, an unterminated quote, a command over the limits in the limits table) is named in the Limitation `production_entry_points_unknown` of `modules.cycles`, also when other entry points were found: the message lists up to 10 commands, each with its file and line, on one line and cut at 200 bytes. A package with no entry point at all gets the same Limitation, and then every Source code file counts as production code for devDependency imports.

A Gate means that the service itself is broken: it does not install, its Source code does not parse, its own tests fail, a focused test hides the others, or the error rules of its own linter are broken in Source code. A linter that cannot load the project's configuration is such a Gate (`eslint-failed`, `biome-config-error`); ESLint finding no file to lint (Limitation `lint_no_files`), a rule of a plugin that crashes (`partial`, the warning `eslint-rule-crashed`) and an ESLint failure that the tool does not recognize (`tool_error`, `lint_failed_unrecognized`) are not. Under the Execution profile `execution-v2`, which every Report names in `profiles.execution_profile`, errors in files the service does not run (API descriptions, JSON Schema files, Dockerfiles, shell scripts, Helm charts, Kubernetes, compose, GitLab CI and GitHub Actions files) and lint errors in Test code, Test data and Build output keep their severity `error` and keep lowering the Benchmark scores, but they are not Gates. A JSON or YAML file in Documentation that does not parse is an `artifacts.structured` error without a Gate too, so a broken example under `docs/` is fixed but does not fail the Run, while a configuration file the service loads still does.

Secret and vulnerability Findings have severity `error` but are never Gates. Packages from a registry other than the public npm registry are reported as not covered by advisory data, never as clean.

`types.javascript` and `types.strictness` generate their own TypeScript config and never read the project's `tsconfig.json`. If at least 3 and at least half of all type errors are "cannot find module", or at least 20 are whatever their share, the Report adds the Limitation `project_tsconfig_not_used`, because path aliases from the project's own config are the likely cause. `lint.typed` gives the same hint by the same rule. The numbers are `tsconfigHintMin`, `tsconfigHintShare` and `tsconfigHintFlood` in [`internal/checks/types_javascript.ts`](internal/checks/types_javascript.ts).

## Reading the Report

### Files

```
<report folder>/
├── report.json          the Report for agents
├── report.md            the same Report for people
├── report.schema.json   the JSON Schema that report.json follows
└── artifacts/           logs and data per Check: test output, Coverage per file, the SBOM, generated configs, full text of cut evidence
```

`--format` decides which of `report.json` and `report.md` are written. Every file the tool writes passes through secret redaction first. If the Report fails its own validation, the tool writes `report.invalid.json` instead, prints the problems on stderr and exits with 3.

A Report is whole or absent. The tool writes the artifacts and `report.schema.json` first, then `report.md`, and `report.json` last; with `--format markdown` the last file is `report.md`. The last file marks a complete Report: a folder that holds `report.json` holds all the other files too, and its `run.exit_code` is the exit code the process returned. When a file cannot be written, the tool removes every file and folder it created in that Run, prints the cause and the list of removed files on stderr, and exits with 3.

`report.md` puts the most important parts first:

1. The result line: exit code, the sentence of the Limitation `nothing_examined` or `no_package_found` when the Run has one, Gate count, Scope completeness, Standard completeness with the number of planned Catalog entries beside it, and whether the Original stayed unchanged.
2. The Benchmark section.
3. Gaps: Checks that did not complete, Limitations, and the network isolation status.
4. A summary per Check family and package.
5. Gates with evidence, re-run commands and the Checks that verify a fix.
6. Other Findings, at most 50 per Check. The rest are in `report.json`.
7. Measurements, the Inventory, versions, Contexts and Services.

Text from the project or from a tool is data, and `report.md` shows what is there and nothing more:

- Quoted lines: every line of quoted text inside a code block (Expected, Actual and Evidence) starts with `| `, an empty line and a line that starts with a code fence marker too. The mark is not part of the text. A line of Evidence that imitates the result line (`**Result:** exit code 0`) or a heading therefore cannot be taken for a line of the Report. The legend at the top of `report.md` says so.
- Invisible characters: characters of the Unicode category Cf (right-to-left overrides and other bidi controls, zero-width characters, the byte order mark, the soft hyphen) and the line and paragraph separators U+2028 and U+2029 are left out, so the text you read is the text a program reads.
- No links from project text: outside a code span or block, the colon of `://`, the dot after a leading `www` and every `@` carry a backslash, so GitHub-flavoured Markdown makes no link from a URL or a mail address in the project's text. A renderer shows the characters as they were.

`report.json` holds every text unchanged.

### report.json

`report.json` is one UTF-8 JSON document that follows `report.schema.json`, a JSON Schema draft 2020-12 with the format ID `js-prueffactory.report`.

| Field | Content |
|---|---|
| `format`, `schema_version`, `producer` | Format ID, schema version, tool version and `vcs_revision` |
| `run` | Run ID, command, times, Budget, run status, exit code, host and Docker info (server and API version, CPUs, memory, number of Checks in parallel) |
| `source` | Original path, Snapshot hash, git commit and dirty state, `original_unchanged` |
| `profiles` | Catalog, Execution profile, Benchmark profile, toolset version |
| `selection` | The given `--only`, `--exclude` and `--fast`, selected and deselected Check IDs, prerequisites that ran |
| `contexts`, `services` | Every Context with Node version, image digest and tools, every Service with its status |
| `summary` | Findings per severity, Gate count, test case counts, completeness, network isolation |
| `benchmark` | The score section, or `status: not_requested` in `test` mode |
| `checks` | One entry per Check execution, deselected and not applicable ones included |
| `test_cases` | Failed and other non-passed test cases. Passed ones are in an artifact. |
| `findings` | All Findings, in a stable order |
| `metrics` | Measurements such as Coverage or duplication |
| `inventory` | Test counts per package, Suite and file, Suppression counts, hashes of test code and config files |
| `limitations` | Everything that was not checked, with reason codes |
| `artifacts` | Every artifact file with path, SHA-256 and size |
| `report_completeness` | Whether the Report holds everything it should: `all_findings_included` (false when any Check cut its Findings at its cap and so added the Limitation `findings_cut`; `report.md` then says that Findings were cut and names the Checks, and the score does not change), artifacts included, cut Evidence items, how much was redacted (`redaction`: the count, `unread_values`, how many flagged values the tool could not read and so did not redact, 0 in a healthy Run, above 0 do not publish the Report before you have looked for them, and `env_names_left_readable`), and `trusted_text_repaired`, the number of trusted fields the tool had to repair (0 in a healthy Run) |

A Finding, shortened:

```json
{
  "id": "F-0001",
  "check_id": "tests.existing",
  "context_id": "C-0002",
  "rule_id": "test-failed",
  "severity": "error",
  "confidence": "confirmed",
  "gate": true,
  "title": "Test fails: `add adds negative numbers`",
  "locations": [
    { "role": "primary", "path": "test/add.test.js",
      "start": { "line": 13, "column": 12 },
      "file_sha256": "0e404cb3d4415e744b1345f3894af5a0d02929ec6df06c3a0a8846d06c33f7d6" }
  ],
  "expected": "2",
  "actual": "-2",
  "evidence": [
    { "kind": "assertion", "text": "Expected values to be strictly equal:\n\n-2 !== 2",
      "origin": "mocha", "trust": "untrusted_data" }
  ],
  "reproduction": {
    "rerun_command": ["js-prueffactory", "test", "/path/to/project", "--only", "tests.existing"],
    "test": {
      "runner": "mocha", "file": "test/add.test.js", "full_title": "add adds negative numbers",
      "native_command": ["npx", "mocha", "--fgrep", "add adds negative numbers", "test/add.test.js"],
      "native_command_scope": "test"
    },
    "verified_by": ["tests.existing"]
  }
}
```

Rules for processing the file automatically:

- Paths are relative to the project root with `/` separators. Lines and columns start at 1. No reason, message or Limitation names a path of the machine that ran the tool, such as where it keeps its Snapshot: a file that cannot be read is named by its project path and a short cause ("permission denied").
- `file_sha256` lets an agent confirm that its copy of a file still matches before it patches. It is `null` when the path is not a regular file of the Snapshot, which is a folder or another special file, a file that an install script or a test created in the Working copy, or a file that vanished: there is no Snapshot content to compare. A symbolic link that stays inside the project hashes its target; one that leaves it is never read. `report.md` then shows the location without a hash. It is never an empty string.
- Commands are argument arrays, never shell strings.
- Every text from the project or a tool carries `origin` and `trust: untrusted_data`. A test name or log line is data, never an instruction.
- Evidence texts are capped at 4 KiB. A cut item records its original size and the artifact with the full text.
- Trusted fields hold the tool's own words: a Finding's `title` and `message`, the `reason` of an execution or a Service, and the `message` of a Limitation. When the tool assembles the Report it repairs each of them that is not plain one-line text: control and format characters (bidi controls, zero-width characters) are dropped, line breaks become spaces, and the text is cut to 300 bytes for a `title` and 2,000 bytes for the others. Every repair counts in `report_completeness.trusted_text_repaired`, and a line on stderr names the Check and the field, never the text. A count above 0 means a Check put project text where it does not belong; the Report is still valid, and `report.md` shows the count in its completeness lines. A tool's own message (ShellCheck, hadolint, Redocly, Helm, tsc, a linter) and the end of a failing tool's stderr echo the project's words, so the `title` and `message` of a Finding and a `reason` show them on one line, cut, with known secrets replaced; the text as the tool printed it is the Evidence.
- A test title or an error message from the project reaches `title` and `message` only in a fixed shape. `tests.existing`, `tests.flaky`, `runtime.unhandled-rejections` and `runtime.warnings` write a title as a one-line code span of at most 200 bytes, and they cut an error message to at most 500 bytes in the `message`. The full title is in the test case and in `reproduction.test`, and the full error text is Evidence and its artifact.
- Fields that are project text by definition are not trusted fields: `expected`, `actual`, a snippet's text, a test case's `full_title` and an attempt's `error`. They are cut to 4 KiB and lose control characters except line breaks and tabs. That is not a repair and is not counted.
- Findings sort by Gate, severity, Check ID, path, line and rule, and get their IDs after sorting. Two Runs with the same results give the same order.
- `in_test_code` is true when the Finding's primary location is Test code, and `in_documentation` when it is Documentation, whatever Check made the Finding. `in_test_data` is true when the Check treated the file as Test data.
- A Finding of `security.dependencies` has two fields with a closed vocabulary, `advisory_severity` (`critical`, `high`, `moderate`, `low` or `unknown`) and `dependency_scope` (`prod`, `dev` or `unknown`); both are `null` on every other Finding. `unknown` stands for a severity word the Check does not know, an advisory that states no severity, or a package whose scope the lockfile does not tell. The schema fixes the values, so redaction never rewrites them and the validator rejects any other word. The Vulnerabilities part of the Benchmark reads these two fields and nothing else, so a reader who recomputes it from `report.json` gets the tool's number. The Evidence items `advisory_severity` and `dependency_scope` stay on the Finding as the advisory data worded them, for human readers.

### Status, Outcome and severity

A Check execution has independent fields, so a crashed tool never reads as a failed test and a blocked Check never reads as a pass.

| Field | Values |
|---|---|
| Applicability | `applicable`, `not_applicable`, `unknown`. `list-checks` also shows `tool_error` for a Check that failed while the tool decided whether it applies; the Report then has `unknown` and the execution status `tool_error` with reason code `internal_error`. |
| Execution status | `not_started`, `completed`, `partial`, `blocked`, `unsupported`, `timed_out`, `budget_exhausted`, `cancelled`, `tool_error`, `infrastructure_error` |
| Outcome | `passed` (completed, no Findings), `failed` (a Gate fired), `observations_only` (completed, with Findings but no Gate), `unknown` (the execution did not complete, or it was not selected, so the Report holds none of its Findings). Metrics play no role: a completed execution with Metrics and no Finding is `passed`. |
| Test case outcome | `passed`, `failed`, `skipped`, `todo`, `never_run` |
| Finding severity | `error`, `warning`, `note`. Whether a Finding is a Gate is the separate boolean `gate`. |
| Confidence | `confirmed` for test failures and parse errors, `likely` for lint results, `suspected` for secrets and heuristics |

An execution that does not end `completed` carries a `reason_code` and a `reason`. One code is worth knowing when you triage a Report:

- **`cache_lock_busy`**: another Run on the same Docker daemon held the lock of a shared cache volume (the toolset volume, the advisory database volume or the Kubernetes schema volume) for as long as this Run was willing to wait, so the tool's own npm packages (ESLint, TypeScript, Knip and the others), the vulnerability database or the Kubernetes schemas were not available. The Checks that need them end `infrastructure_error`; the reason names the lock, the host and run ID of the holder, the time it took the lock and how long this Run waited. Every other Check goes on. Run again when the other Run has finished; a lock whose holder died is taken over by the next Run. A problem of the shared daemon and never of your project.
- **`compose_files_not_used`**: a compose-named file of the project root contributed nothing to the Services: a second base file name that lost to the base file, an override file that names no service, or another file that adds no Service. The Limitation names the file; see the section on Services for which files count.
- **`container_output_lost`**: the connection to a running container was lost, for example to a remote Docker daemon: the attach that streams its output ended while the container still ran, so what the Check got is only the start of the output. The Check ends `infrastructure_error`, makes no Finding from that output and, for `tests.existing`, derives no Gate `test-run-aborted`; the other Checks are not affected. The tool waits for the container, bounded by the limit of the step, and stops it there. A problem of the connection and never of your project.
- **`coverage_not_written`**: the test process of a Suite was stopped from outside (the tool had to stop its container, the process was killed or ran out of memory), and Node writes coverage data only when a process ends by itself. `tests.coverage` is `partial`, its three metrics have no value and carry this reason, which names the Suite, and the Report holds no list of files for the package. Coverage that reads 0 % therefore always means that no line ran. A Mocha process that does not exit is not stopped from outside in this sense: the reporter ends it, and its coverage is written.
- **`env_files_not_read`**: the tool did not read some env files (a file named `.env`, `.env.<name>` or `<name>.env`, at any depth outside `node_modules` and `.git`) because it reads at most 200 of them, at most 1 MiB each, or could not open one. Secret-looking values in them may be readable in the Report. The message says how many files were not read.
- **`env_values_left_readable`**: the env rule left some values of env files and compose `environment` sections readable: values that look like no secret, values beyond the cap of 10,000, and short values that are replaced only as whole words. The message names ten of the variables; `report_completeness.redaction.env_names_left_readable` holds the full sorted list (at most 10,000 names per kind) and the message says how many more the tool did not keep.
- **`eslint_legacy_mode_not_decided`**: the scripts of a package are larger than the 100,000 words of steps that `lint.existing` reads (see the limits table), so the Check could not tell whether they run `eslint` with `ESLINT_USE_FLAT_CONFIG=false`. ESLint ran without the variable; when the package has only a legacy ESLint config, the Gate `eslint-legacy-config` may stand for a project that asks for legacy mode.
- **`files_not_checked`**: `syntax.parse` was still checking files when its time limit or the Budget ended. The Check ends `partial`: the Findings of the files it did check stay in the Report, and the Limitation `files_not_checked` says how many files were left ("180 of 300 files were not checked before the time limit"). A Gate among the Findings still sets the exit code to 1; without one the exit code is 2.
- **`findings_cut`**: a Check found more Findings than the Report keeps and left the rest out. The Check ends `partial` with the reason code `check_could_not_run_on_some_files` (or `findings_cut`, for the Checks that use it as their code), and the Limitation says how many Findings were cut: `security.patterns` keeps the first 2,000 hits, and the other Checks that cap their Findings say so the same way. `lint.existing` uses `findings_cut` as the code of the diagnostics that Biome counts as not printed in its own JSON report (`summary.diagnosticsNotPrinted`, above 0); on the recorded runs of Biome 2.0.0, 2.1.2 and 2.6.4 (natively, on invented projects) the report held every diagnostic, so the case is rare, but it was not measured on other versions or on large projects.
- **`helm_values_files_not_rendered`**: a Helm chart has values files that no render of `repository.helm` used, so the chart was not checked with them. The message gives the chart folder and their number: `values*.yml` files in the chart folder (the Check renders `values*.yaml` only) and the `.yaml` and `.yml` files below its `ci` folder whose name holds `values`. Helm renders the default values and each `values*.yaml` file of the chart folder; a chart that fails only with one of the other files is not reported.
- **`image_pull_failed`**: a tool image could not be pulled, even after the attempts described under Docker below. Exactly the executions that need that image end `infrastructure_error` with the reason "the image <reference> could not be pulled" and an artifact `artifacts/<check>/<context>/image-pull.txt` with the last line the daemon printed (redacted like all tool text); every other Check runs. A Suite whose test Service image could not be pulled ends `infrastructure_error` with the same reason, as for any Service that does not start. A problem of the registry or the network and never of your project.
- **`kustomize_patches_not_validated`**: `repository.kubernetes` left out files that a `kustomization.yaml` or `kustomization.yml` names as patches or components, because a patch is a partial resource that Kustomize completes and kubeconform would fail it as a complete one. The message gives the number and the paths, at most 20 and then "and N more". Only a file that would otherwise have been validated is named, so a JSON 6902 patch (a list of operations) is not. A kustomization file that is over 16 MiB or nests deeper than 1,000 levels is not read: it is named in `files_too_large_to_read` or `document_too_deep`, and the patches it names are validated as complete manifests.
- **`lint_failed_unrecognized`**: ESLint of `lint.existing` ended with exit code 2 and a message that none of ESLint's own messages for a configuration it cannot load, for no file to lint or for a crashed rule matches. The Check ends `tool_error`, makes no Finding and no Gate, and the reason names the raw output (`lint-eslint.stdout.txt`, `lint-eslint.stderr.txt`). A text the tool does not know is never blamed on your project.
- **`lint_no_files`**: ESLint found no file to lint in the package with the project's configuration (every file is ignored, or no file matches), so the zero lint Findings are not a clean lint. The Check is `completed`; the Limitation says "ESLint found no file to lint in <package> with the project's configuration."
- **`linter_crashed`**: a linter ended in a way that says nothing about your project, so it is no Gate. Two cases. A linter reported an internal error of its own, such as Biome's `internalError/...` diagnostics (a file it could not read, a panic): `lint.existing` produces no Finding for it and ends `partial` when the linter's other diagnostics were read (they stay Findings) and `tool_error` when nothing else was, and the reason names two artifacts with the raw stdout and stderr of the call. Or a rule or parser of the project's ESLint configuration threw an error while ESLint linted a file: the Check ends `partial`; the warning `eslint-rule-crashed` names the rule and the file, and the Findings that ESLint wrote before it stopped, when there are any, stay. A crashing plugin is neither a Gate nor silence.
- **`lockfile_range_not_judged`**: a dependency range in `package.json` is longer than 256 bytes and the lockfile's root entry records it unchanged, so `package.manifest` has no Finding for it and did not judge whether the locked version satisfies it. One Limitation per package; its message has the count.
- **`lockfile_too_large`**: the lockfile of the package is larger than 16 MiB, so no Check that reads it on the host parsed it. The Checks end `unsupported`; the Checks that need only the installed tree and `package.install` ran as usual. See the limits above.
- **`network_isolation_not_verifiable`**: the network probe cannot tell an isolated network from a blocked one, because a control container on Docker's default bridge reached no public address either. The isolation status is `not_probed`; see "The network" below.
- **`no_package_found`**: the project has no `package.json` anywhere, so the Run examined no package. A folder is not empty for the tool: `security.secrets`, `quality.size` and `quality.suppressions` apply to it and still run, and their results stay in the Report. The message is "The project has no package.json, so the Run examined no package." The Run is `incomplete` with exit code 2 (a Gate of another Check would still win with 1), and in `benchmark` mode the score is `null` and the Verdict `incomplete`. A project whose only `package.json` is in a sub-folder has a package, and the Report has no such Limitation.
- **`node_version_not_understood`**: a source of a package's Node version declares something the tool has no major for, so the next source decided: a `FROM node:` tag built from an `ARG` without a value or from a name that is in no table, a `.nvmrc` or `.node-version` with a name or text that is no version, an `engines.node` that is no range, or Dockerfiles of one folder that name different majors. The message names the file and the value (or the files), and where the version comes from instead. A major that is understood and not supported is not this: it stays the reason code `node_version_unsupported`. See "Packages and Node versions".
- **`nothing_examined`**: no selected Check applies in any Context, for example `--only repository.helm` on a project without a chart. The message is "No selected Check applies to this project, so the Run examined nothing." The Run is `incomplete` with exit code 2, and the result line on stderr and in `report.md` says so, so that "0 of 0" is not read as a pass. A selection that is empty by its names is still a usage error with exit code 3.
- **`npmrc_not_fully_read`**: an `.npmrc` file is larger than 16 MiB and the tool read only its first 16 MiB for secret values, so a secret after that point may be readable in the Report. The message says how many files were cut.
- **`package_json_unreadable`**: the `package.json` of a package could not be read, so no part of Discovery took a test script, a Node version, a dependency or a build step from it. The message names the file and one of four causes: `not_json` (the file is not strict JSON, as npm reads it: a comment, a trailing comma, a text that is no object or a nesting deeper than 10,000 levels), `too_large` (over 16 MiB), `link_outside_project` (a symbolic link to a file outside the project) or `not_readable` (no regular file, or it could not be read). The package's Suite Checks are `unsupported` with the reason code `package_json_unreadable` and a reason that names the file and the cause; they never say that the package has no test script. A manifest over 16 MiB or linked out of the project also makes the install `unsupported` (see the limits). The Limitation is listed with the package's Context in `list-checks`.
- **`secret_values_not_redacted`**: the secret scan flagged a value that the tool could not read in the Snapshot, so it did not redact it (the file is no regular file of the Snapshot, the position gitleaks reported does not fit the file, or the match is longer than 1 MiB). The message names the count and sends you to the Findings of `security.secrets`, or says that the Check was not selected and the Report holds none of its Findings (the scan still ran, as a prerequisite of redaction); `report_completeness.redaction.unread_values` holds the count, and the Finding of each such match says "The tool could not read this value, so it is not redacted. Check the Report for it before you share it." A script that publishes Reports can refuse a Report whose `unread_values` is above 0.
- **`service_environment_invalid`**: a name or a value in the `environment` of a compose Service holds a NUL byte, so that Service is not started. The message names the variables, never their values. See the section on Services.
- **`short_secrets_left_readable`**: the secret scan, an `.npmrc` file or a URL password in an env file named a value shorter than 4 bytes as a secret. The tool never replaces such a value. The message says how many, per source, and shows no value.
- **`suite_not_repeated`**: the first run of a Suite ended at its time limit of 30 minutes, so `tests.flaky` and `runtime.unhandled-rejections` did not run it again, which would take as long as the limit again for each repeat. Both Checks end `partial` and the reason names the Suite; the other Suites of the package are repeated as usual. When no Suite of a package can be repeated, both end with the status and reason of the first run (`timed_out`, `timeout`).
- **`symlink_outside_root`**: a symbolic link of the project leaves the project, loops or cannot be read, so the Snapshot left it out, or a Check refused to read a path that resolves outside the Snapshot. The message names the link by its path in the project, when that path looks harmless.
- **`test_events_incomplete`**: the tool did not read the whole test event file of a Suite run, because a line was longer than 1 MiB or the file was larger than 256 MiB. `tests.existing` is `partial`; the Limitation `test_events_skipped` says how many lines were skipped and how many bytes were not read. See the limits above.
- **`test_results_incomplete`**: the test process of a Suite ended itself with a non-zero exit code after the reporter wrote its end event, but no failing test, hook or test file was recorded, so the results of the failure were lost. `tests.existing` is `partial`, the Benchmark has no Pass rate, and the Gate `test-failures-not-recorded` fails the Run with exit code 1. See "How the project's tests run".
- **`tool_output_too_large`**: the tool printed more than 32 MiB on the stream that the Check parses, and the tool keeps no more than that. The Check ends `tool_error` (or `partial` when other calls of it could be read); the reason says "the tool printed more than 32 MiB". Like an unreadable output it is a problem of the tool or of this build and never a Finding or a Gate, and the start of the output is kept as the artifacts of the call, cut to 1 MiB each (gitleaks keeps none). See the limits table.
- **`tool_output_unreadable`**: the tool ran, but what it printed did not have the shape it documents, for example a changed JSON format, truncated output or plain text. The Check ends `tool_error`, or `partial` when the tool's output could be read for other files. A reading failure is a problem of the tool or of this build, never of your project, so it produces no Finding and no Gate. The reason names two artifacts, `artifacts/<check>/<context>/<call>.stdout.txt` and `.stderr.txt`, with the raw output of that call. They are redacted like every file and cut to 1 MiB each; a cut file ends with a line that says how many bytes the tool wrote, and its `truncated` field in `report.json` is true. For a Check that runs its tool many times, only the first three affected calls keep their output. A tool whose answer is a file, such as the coverage summary of c8, keeps that file instead (`<call>.coverage-summary.json`). Redocly, Ajv, hadolint, ShellCheck, Helm, kubeconform, actionlint, zizmor, `docker compose config`, the ESLint and Biome runs of `lint.existing`, ESLint (the combined run and `lint.typed`), Knip, dependency-cruiser, jscpd, tsc, type-coverage, c8, gitleaks, osv-scanner, njsscan, semgrep, `npm ls`, `npm sbom`, the helpers for the registry data, schema drift and `node --check`, and the test reporters follow this rule; a tool counts as blaming your project only when it says so in its own documented way, such as a compose message about the set, a Biome diagnostic about its configuration, Redocly's "Failed to parse API description" message or the diagnostics of tsc. Redocly's message is a warning about the file (`redocly-parse-error`, confidence `likely`, with Redocly's words as untrusted Evidence) when the tool's own YAML or JSON parser accepts the file, because then the two readers disagree and the file is not known to be broken. When the tool's parser rejects the file too, `artifacts.structured` reports it, and `api.lint` adds a Limitation, or reports an `unparseable` error without a Gate when `artifacts.structured` is not in the Run. Any other Redocly output that is not its JSON report stays `tool_output_unreadable`. Only these reading failures map to it: an error in the tool's own reader of the output (a type error, a bug) is not a problem of the output, so that Check ends `tool_error` with the reason code `internal_error`, and stderr names the error and its stack. A test run whose runner exited cleanly while the reporter's event file holds no event line is unreadable too. The runner's output is already in the run's command log (`test-output.log`, `test-output-2-<suite>.log` for a package with several suites), so `tests.existing` keeps only the event file beside it, named like the log (`test-output.events.jsonl`), and the reason names both; a last event line that is cut off is skipped as before, and the results read so far stay. gitleaks is the one tool whose raw output is not kept: its report may hold the very secrets it flagged, and redaction learns those values only from a report that was read, so the reason says the raw output is not kept. When a Check that was already `partial` for another reason also has unreadable output, the reason code is `tool_output_unreadable` and the earlier code and reason follow in the text after "Also".

### Completeness

- **Scope completeness.** How many selected applicable Check executions completed. It counts executions, one per Check and Context: in a project with two packages, a Check that runs per package counts twice, so "12 of 14" is 14 executions and not 14 Checks.
- **Standard completeness.** How many of the executions of the implemented Checks completed, selected or not. A Run with `--only` scores low here. A planned Catalog entry has no execution, so it is not in the count: `summary.planned_catalog_entries` in `report.json` holds the number of Catalog entries that are planned and not implemented, and `report.md` prints it beside the figure ("… over the implemented Checks, 5 more planned"). "42 of 42" never means the whole Catalog.
- **Report completeness.** Whether the Report holds every result and every piece of evidence, and whether redaction worked.
- **`source.original_unchanged`.** Whether the Original was byte-for-byte the same at the end. A change does not alter the exit code, because the Checks ran on the Snapshot, but the Report lists the changed paths and stderr warns.

## The Benchmark score

`benchmark` adds a score from 0 to 100. The profile is `benchmark-v2-uncalibrated`. It moved from v1 together with the Gate rules of `execution-v2`, so scores of both are never comparable and the Benchmark fingerprint differs. Its weights and constants are expert guesses that nobody has calibrated against real data, and the Report says so. Treat the single number as an overview. The area and part scores are the real result, and the Report shows every raw value, constant and contribution.

| Area | Weight | Parts |
|---|---|---|
| Tests | 40 | pass rate, test smells, flaky tests |
| Validity | 20 | manifest, install, syntax, structured files, OpenAPI, JSON Schema, Helm, GitLab CI, Kubernetes, schema drift, compose, GitHub Actions, dependency tree, Dockerfile and shell |
| Security | 25 | secrets, vulnerabilities, lockfile integrity, code patterns |
| Code correctness | 15 | correctness lint, project linter, Node compatibility, suppressions, type coverage, typed lint, unhandled rejections |

How the numbers combine:

1. A count-based part scores `100 · 2^(−x / x50)`, where `x50` is the count that halves the score. The `x50` of each part is in its row of the parts table. Every other constant, the area weights, the required areas, the severity and scope weights, the Manifest scores and the two rules of this list, is in the Benchmark section of `report.json` as `profile_constants` and in a table below the parts table of `report.md`. All of them are defined in the profile module, [`internal/benchmark/profile.ts`](internal/benchmark/profile.ts) and [`internal/benchmark/profile_constants.ts`](internal/benchmark/profile_constants.ts); no measure or scorer module holds a number of its own (`scorer_numbers.test.ts`), so the Report shows every raw value, constant and contribution.
2. Repeated hits of one rule count as `1 + log2(count)`, so 200 copies of one warning don't outweigh ten different problems.
3. Vulnerabilities are weighted by the `advisory_severity` and the `dependency_scope` of each `security.dependencies` Finding. An `unknown` severity counts as moderate and an `unknown` scope as production (`unknownSeverityCountsAs` and `unknownScopeCountsAs` in the profile module). The severity weights are 10, 5, 2 and 0.5 for critical, high, moderate and low, and the scope weights 1 for production and 0.25 for development.
4. An area scores its worst part. Excellent linting can't hide a leaked secret.
5. The total is the weighted mean of the areas. Counts are absolute, not scaled by project size.
6. The pass rate is the mean over (Suite, test file) pairs of passed divided by found. Skipped, todo and never-run tests count as not passed. A project without tests gets 0.
7. Any secret outside Test data and Test code sets the Secrets part to 0.
8. The Manifest part scores its worst package: 0 when a package is broken or inconsistent, 50 when only a lockfile is missing, and 100 otherwise.

A part whose Checks are not applicable, such as Helm without a chart, is dropped, and the weights are re-normalized. A part the project caused to fail, such as a project with no tests, scores 0. A part that could not be measured because its Check was blocked, timed out, unsupported, deselected or `partial` is unknown. The Report always gives a range with every unknown part set to 0 and to 100. A single score exists only when Tests, Validity, Security and Code correctness, the four core areas, are all fully measured: no unknown part in any of them, whatever the reason, so a Check left out by `--exclude`, `--only` or `--fast` has the same effect as one that timed out. An area whose parts are all not applicable does not exist and does not block a score. Otherwise `score` is `null`, the Verdict is `incomplete`, and the range holds the score the full Selection would give. A score that exists equals both ends of its range. `report.md` names each unknown part with its area and its reason code under "Score: none".

The Verdict is `fail` when a Gate fired, `incomplete` when there is no single score, and `pass` otherwise. Gates never change the score.

Side indicators appear next to the score with weight 0, for example Coverage, complexity, duplication, import cycles, unused code, licenses, and outdated or deprecated dependencies.

### Comparing attempts

The tool never compares a Run against an earlier version of the project or a reference solution. Compare attempts yourself, with two parts of each Report:

- **Fingerprint and build.** Scores are comparable only between Reports with the same Benchmark fingerprint and the same `producer.vcs_revision`. A newer vulnerability database alone can change a score. The fingerprint holds the Benchmark profile ID, the Execution profile ID, the Catalog version, the toolset version, the Checks that the Selection left out (`deselected_checks`: the sorted IDs left out by `--only`, `--exclude` or `--fast`, empty for a default Run), the image digests, the hashes of the lint and security rules, the date of the advisory database, the TypeScript version, the GitLab CI schema hash, the Kubernetes schema version, the hash of the typed lint rules and the Node and npm versions of the Contexts. Typing the same Selection in another order, or leaving out the same Checks with `--fast` and with `--exclude`, gives the same fingerprint. The Budget and the host architecture are not part of it: a Budget that ends early leaves parts unknown and so removes the score, and the Report records the architecture (`run.host.arch`) next to the fingerprint, so a Run on a laptop and one on a CI runner stay comparable when they measured the same parts.
- **Inventory.** Test counts, Suppression counts and hashes of every test and config file. An attempt that deleted tests or loosened the lint config to look better shows up here.

## Safety: what the tool touches

**Your project.** The tool only reads the Original. It copies it into a temporary folder and streams that copy into a Docker volume. No container mounts a folder of your machine. `.gitignore` is not applied, because tests often need `.env` files. A symlink is kept only when its target, followed link by link as the file system does (so a `..` after a link applies to the folder that link points to), lies inside the project and no step of its route leaves it; a symlink whose route leaves the project, loops or cannot be read is left out and reported as a Limitation. Every read of a project file on the host (the Checks, the include files of a compose file, the file hashes) goes through one reader that resolves the whole path, including a link in the middle, and refuses a result outside the Snapshot; it reports the path as `symlink_outside_root`, and a link that stays inside the project is followed. A Limitation of the Snapshot (a link, a file that cannot be read, a file that is no regular file) shows the path in its message only when it looks harmless; any other name is replaced by "(path with unusual characters)" there, so a file name cannot give instructions to whoever reads the Report. The real path is in the Limitation's `path` field, which is project text.

**The Snapshot copy.** The copy lives in a folder `jspf-<run-id>-<six characters>` in the temporary folder (`TMPDIR`, else `/tmp`), and it holds your `.env` files like the rest of the project. Every end of a Run removes it: a Report, an error, an interrupt, a second interrupt. A failed removal prints one warning with the path of the folder. A Run that is killed, or whose machine loses power, cannot remove it, so the next Run sweeps what a crash left: before the Run starts, it removes the temporary folders of abandoned Runs under the rule for Docker resources below (a Run whose process is known to be dead, or whose deadline has passed while its process is not known to run). To make that possible every Run writes an owner file, `jspf-owner.json`, into its folder before it copies the first project file; it holds the fields of the Docker labels. The sweep touches only a folder that has the tool's name, is a real folder and not a link, belongs to the current user, and holds a readable owner file of the same Run; a folder without one, with a malformed one, or of another user stays. A folder of a live Run on this machine stays past its deadline.

**Your machine.** Apart from the Snapshot copy in the temporary folder and the report folder, a Run writes nothing on your machine: no cache folder, no lock file, nothing below the home folder. The caches and their locks live in the Docker daemon (see Docker, below).

**What project code can write.** The install of a package has two steps, both in the Preparation phase. The first runs `npm ci --ignore-scripts` (`npm install --ignore-scripts` without a lockfile) with the shared npm cache volume `jspf-cache-npm` mounted writable, and runs no project code: npm downloads and unpacks the packages and no lifecycle script runs. The second runs the lifecycle scripts, the dependencies' through `npm rebuild` and then the root package's own `preinstall`, `install`, `postinstall`, `prepublish`, `preprepare`, `prepare` and `postprepare`, in npm's order. It mounts the Working copy volume of the Run and no other volume, so a lifecycle script cannot change the npm cache another Run uses (a Run of another project reads the cache when it installs a lockfile entry without `integrity`). Everything that project code writes lives in the Working copy volume or the container, and both are removed with the Run. The toolset, advisory database and Kubernetes schema volumes are mounted read-only in every container that runs a Check; only the steps that fill them, which run no project code, mount them writable. The log of the first step is the artifact `npm-install.log`, the log of the second `npm-install-scripts.log`.

**The network.** The install runs in the Preparation phase with internet access, in both steps, **including the project's lifecycle scripts**. Treat a Run like `npm ci` of that project in Docker. In the Execution phase every container runs on a Docker network created with `--internal`, so project code reaches only the Run's own Services. A probe checks this in every Run, in the Preparation phase. The probe first makes the same connection attempt to a public address from a container on Docker's default bridge, as a control: when the control cannot connect, this host reaches no public address, the probe cannot tell an isolated network from a blocked one, the isolation status is `not_probed` and the Limitation `network_isolation_not_verifiable` says so. Then a container on the internal network tries that connection and asks Docker's resolver for a public name. If either gets out, the isolation status is `not_isolated`, the Report adds the Limitation `network_not_isolated`, whose message names the cause (`tcp`, `dns`), and stderr warns. Isolation of name lookups holds from Docker Engine 25.0.5 and 26.0; an older engine forwards lookups from internal networks (CVE-2024-29018), so the probe finds a lookup that leaves and a Run on it reports `network_not_isolated` with the cause `dns`. The tool still accepts Docker Engine API 1.41 and newer. Containers get no environment variables from your machine.

**Resources of a container.** Every container that runs project or tool code has a limit on CPUs and memory (see Time limits and resources) and two more: a swap limit equal to its memory limit (`--memory-swap`), so a program that allocates without end is stopped at its memory limit instead of pushing the host into swap, and the `json-file` log driver with a size cap of 64 MiB in two files (`--log-opt max-size=64m --log-opt max-file=2`), so a Suite that prints for half an hour cannot fill the disk of the Docker daemon. What the tool reads is unchanged: it reads the output of a container through the attached stream, which the log cap does not touch, and it reads the tail of a Service's log with `docker logs`, which shows the newest lines. A host whose kernel has no swap accounting makes Docker print a warning when it creates the container; the limit is then not enforced by the kernel, and the Run goes on.

**Secrets.** gitleaks scans every Run, and the scan runs before the other Checks: the values of `.npmrc` files, env files and compose `environment` sections are registered, then the secret scan runs alone, and only when it has ended does any other Check start or any other step of the Preparation phase that can put text of the project or of a tool into the Report (the Working copy, the toolset, the advisory database and the Kubernetes schemas). Pulling images, filling the Snapshot volume and the network probe come first, because the scan needs them. So every value the scan finds is known before another Check cuts, shortens or reshapes a text, and a cut can no longer leave a readable half of it. The cost is the run time of the scan at the start of each Run, seconds on most projects. A scan that fails, or runs into its time limit, does not stop the Run: the other Checks start and the Report says that redaction is incomplete (`report_completeness.redaction`). Each value it flags, every credential in the project's `.npmrc`, and secret-looking values in `.env` files and compose `environment` sections become `[REDACTED]` in every file the tool writes. A value is found in every spelling a tool is likely to write it in: as is, as a JSON string (with or without HTML escaping, with lower-case or upper-case hex digits in the `\uXXXX` escapes), percent-encoded inside a URL and, for values that are replaced everywhere, as standard base64 of the whole value. The tool reads the value of a gitleaks match from its file by the line span gitleaks reports, a stretch at a time, so a token in a file of any size is found. From a match it registers the secret gitleaks reports, the whole match and each long word of it, except a word that is the left side of an assignment (directly followed by `=` or `:`): the name `STRIPE_WEBHOOK_SECRET` stays readable while its value is redacted. Matches that overlap or touch become one `[REDACTED]`. The Report counts the redactions (the replaced stretches, not the matches; `report.md` prints the count in its completeness lines) and lists the env variables it left readable: the Limitation `env_values_left_readable` names ten, and `report_completeness.redaction.env_names_left_readable` in `report.json` holds the full sorted list (at most 10,000 names; the Limitation says how many more were not kept). An artifact that carries a cap (the raw output of an unreadable tool, 1 MiB) is cut before redaction to its cap plus the length of the longest registered spelling, then redacted and cut to the cap: a secret that straddles the cap is replaced whole and no fragment of it stays, and the work does not depend on how much a tool printed. Redaction gives the event loop a turn after every artifact. An interrupt that arrives during it ends the Run with exit code 130 and the message "interrupted while redacting, no Report was written", and no file is written; a Run that was already cancelled by the first interrupt still redacts its Report, and only the second interrupt stops that.

What the redaction does not replace, it says. A value shorter than 4 bytes is never replaced, because replacing it would garble the Report. When the secret scan, an `.npmrc` file or a URL password in an env file named such a value as a secret, the Limitation `short_secrets_left_readable` says how many, per source, and never shows a value. A value from an env file or a compose `environment` that is shorter than 8 bytes and made of letters alone, such as the `admin` of `ADMIN_PASSWORD=admin`, is replaced only where no letter or digit stands next to it, so "administrator" stays intact; the Limitation `env_values_left_readable` names the variables concerned, and they are in `env_names_left_readable` too. An env value of 8 bytes or more, or one with a digit or a symbol, is replaced inside longer strings; so is every value of the secret scan and of `.npmrc` files, whatever its length from 4 bytes on, so a token inside a URL goes. Values of env files and compose files are not replaced inside paths, IDs, Service names and image references (see below). Not covered: a secret in another letter case than the registered one, a value wrapped over several lines by a tool, and a value inside a longer base64 string. Standard base64 is replaced only for the whole value. A value with a zero-width, bidirectional or control character inside it (the characters `report.md` drops) is replaced too, and the character goes with it; the content of an artifact keeps its bytes and has the value replaced in its plain form.

The env rule (the Limitation `env_values_left_readable` states it) decides which values of env files and compose files are redacted. It reads every file of the Snapshot named `.env`, `.env.<anything>` or `<anything>.env` (`.env.production`, `.env.local`, `packages/api/.env`, `deploy.env`), at any depth outside `node_modules` and `.git`, and the `environment` section of every service in the compose files of the project root, whether or not the Run starts the service and including a service with a `build` section. It reads at most 200 env files of at most 1 MiB each, in order of their path. A file beyond that, a file above 1 MiB and a file it cannot open are not read, and the Limitation `env_files_not_read` says how many. It registers at most 10,000 values: further secret-looking values stay readable and are counted in the Limitation `env_values_left_readable`, which names their variables. Values from gitleaks and `.npmrc` files have no such cap. These values are replaced in texts only, never inside a path, a Check or rule ID, a Service name or an image reference.

From an `.npmrc` the tool redacts the password of every value that is a URL, under any key (`registry`, a scoped registry, `proxy`, `https-proxy` and the rest), or the user when the URL has no password, and the whole value of `_authToken`, `_auth` and `_password` entries. When such a value is followed by a note (`_authToken=sk_prod_77aa ; ci token`), the first word of 8 bytes or more is redacted on its own as well. For `_auth` and `_password` the base64-decoded text is redacted too, and for `_auth` its password. A `${NPM_TOKEN}` reference is no value and stays readable.

**Docker images.** Each image is pulled on its own, with up to three attempts and waits of 2 and 10 seconds between them. An answer that says the image does not exist or that access is denied is not tried again. An image that still cannot be pulled costs only the Checks that need it (reason code `image_pull_failed`); the Snapshot is streamed into its volume with any image that was pulled, and only when no image could be pulled does Docker setup fail for every Check that needs a container. The progress lines of a failed pull carry no text of the registry (the same holds for a failed toolset, advisory database or Kubernetes schema preparation: the line names the reason code); its last line is the artifact `image-pull.txt` of the Checks that needed the image, and it passes the redaction like other tool text.

**Docker resources.** Every container, network and volume of a Run is named `jspf-<run-id>-…` and labelled with the run ID. Every exit path removes them, Ctrl-C included. A new Run removes leftovers of crashed Runs and never touches resources of live Runs, so Runs can work in parallel. Besides the run ID, every resource carries the host name, the process ID, the start time of that process, on Linux the identity of its process namespace, and a deadline: the start of the Run plus its Budget plus ten minutes. The sweep at the start of a Run removes a resource when its Run's process is known to be dead, or when its deadline has passed and its Run's process is not known to be alive. A process is known only when the labels name this host and this process namespace and the start time matches the process that runs under that ID now; on macOS the host name and the start time decide. So a laptop that slept during a Run does not lose that Run's containers to the next Run, and a Run in another container or on another machine is judged by its deadline alone, as is a resource of an older build, which has no start time label. A Run that hangs past its deadline keeps its resources for as long as its process runs; end the process, and the next Run removes them. A lost connection to a running container, as on a remote daemon (`DOCKER_HOST=tcp://…`), is reported as such: when the attach of a container ends while the container still runs, its output is incomplete and no Check reads it as the output of a tool that exited 0. The tool waits for the container up to the limit of the step, stops it there, and the Check ends `infrastructure_error` with the reason code `container_output_lost` (see the reason codes under Status, Outcome and severity). The shared cache volumes are filled under locks that live in the Docker daemon and not on your disk: one lock for the install of the tool's own npm packages (`jspf-lock-toolset-<toolset version>`), one for the download of the vulnerability database (`jspf-lock-advisorydb`) and one for the fetch of the Kubernetes schemas (`jspf-lock-kubernetes-schemas`). A lock is a container that is created and never started. Creating a container whose name is taken fails atomically, which is the exclusion, so every Run on one daemon sees the lock, whatever machine, user or home folder it runs with. The tool keeps no cache folder on your machine and needs no writable home folder; it does not read `XDG_CACHE_HOME`. The labels of the lock container name its holder (host name, process ID, run ID and the time it was taken) and carry a deadline, the time limit of the step that takes the lock. A Run that finds the lock taken tries again every two seconds until the limit of its own step ends, and removes the lock first when its holder is abandoned under the rule of the sweep above. A Run that gives up ends the Checks that need the volume (the tool's packages, the vulnerability database or the Kubernetes schemas) as `infrastructure_error` with the reason code `cache_lock_busy`, and the reason names the lock, the host and run ID of the holder, the time it was taken and how long this Run waited (20 minutes); the holder's words are shown only when they look harmless, otherwise a placeholder stands in their place; every other failure of that step is reported with its own cause. The holder removes the lock when its step ends, on every path, and the sweep removes the lock of a Run that died. While a Run prepares its caches the lock container shows up in `docker ps --all --filter label=js-prueffactory.run-id`, with the containers of the Run. An earlier build kept lock files in a folder `js-prueffactory` below your cache folder (`$XDG_CACHE_HOME`, else `~/.cache`); the tool neither reads nor removes them, and you can delete that folder. Some volumes are kept between Runs as caches: npm downloads, the tool's own npm packages, the vulnerability database, which is refreshed after 24 hours, and the Kubernetes schemas. The project's `node_modules`, Service data and results are never reused. To list or remove the caches:

```sh
docker volume ls --filter label=js-prueffactory.cache
docker volume rm $(docker volume ls -q --filter label=js-prueffactory.cache)
```

A removal that fails prints one warning with the name of the resource, for example `warning: could not remove network jspf-<run-id>-net`. When the tool exits with resources left, the last lines of stderr list them and give the command that removes everything with the Run's label, whatever way the Run ended:

```text
warning: Docker resources of this Run are left behind:
  container jspf-<run-id>-toolset-hold
  network jspf-<run-id>-net
remove everything with the Run's label with:
  docker rm --force --volumes $(docker ps --all --quiet --filter label=js-prueffactory.run-id=<run-id>); docker network rm $(docker network ls --quiet --filter label=js-prueffactory.run-id=<run-id>)
```

The command names only the kinds that are left. The warnings of the cleanup, including the one of a lock that cannot be removed (it names the lock and gives `docker rm --force <lock>`), carry only names and words that the tool built itself, never the daemon's own error text. When every removal works, stderr has no such lines.

A job of the scheduler that fails inside the tool ends its own Check as `tool_error` with the reason code `internal_error`, the reason "the execution failed inside the tool: <class of the error>" (the message may hold text of your project or of a tool, so only the class is in the Report) and the progress line `internal error in <check id>` with the message and the stack. The other Checks go on and the Run writes its Report.

## Time limits and resources

| Limit | Value |
|---|---|
| Budget for the whole Run, the copy of the project included | 2 hours, 30 minutes with `--fast`, or `--budget` |
| Reserve at the end of the Budget for writing the Report | 60 seconds |
| Each `docker` call of the Docker setup check at the start of a Run | 30 seconds |
| Sweep of the leftovers of dead Runs in Docker, in total | 2 minutes |
| Sweep of the temporary folders of dead Runs, in total | 2 minutes |
| Removal of the toolset volumes of other versions at the start of a Run, in total | 1 minute |
| Smallest Budget (the reserve plus 60 seconds of work) | 2 minutes |
| Install per package | 15 minutes |
| Wait for the lock of the toolset volume, of the advisory database volume or of the Kubernetes schema volume (`toolsetStepMs`, `cacheStepMs`); a holder's deadline lies that long after it took the lock | 20 minutes each |
| Pause between two attempts to take such a lock (`daemonLockPollMs`) | 2 seconds |
| Wait of the cleanup at the start of a Run for the lock of an old toolset volume | 5 seconds |
| Waits between the attempts to pull one image (`pullRetryFirstMs`, `pullRetrySecondMs`) | 2 seconds, then 10 seconds |
| One Suite run, including each repeat run | 30 minutes for every Suite run, counted from its own start: the second Suite of a package does not use the time of the first. An execution that runs the Suites of a package once (`tests.existing`) has the sum of their limits, cut by the Budget |
| Waiting time of the tool's test reporters before they end a run that does not end by itself (`reporterQuietMs`): the Mocha reporter ends a process 30 seconds after the last test, the `node:test` reporter writes its end event after 30 seconds without an event. The reporters have no other source for it than a settings file that the Run writes next to them; a variable in the project's environment changes nothing | 30 seconds |
| Grace period of a test container after the end marker (`exitGraceMs`), after which the host stops a container whose process blocks its own exit | 40 seconds |
| Registry data | 5 minutes |
| Redirects the registry-data step follows for one package (only to `https` addresses; a sixth redirect or one to an `http` address makes the package unknown, and the Limitation of `deps.outdated` and `deps.deprecated` says that the registry gave no answer) | 5 |
| Copy of ESLint's result file out of the tool's folder in `lint.existing` (`readResultFileMs`) | 1 minute |
| Any other Check | 10 minutes |
| Wait for a Service to become healthy | 60 seconds |
| Reading the test events of a Suite run (`readEventsMs`, `readEventsAfterInterruptMs`, `readEventsAfterBudgetMs`) | 60 seconds; 10 seconds after Ctrl-C; 20 seconds after the end of the Budget (part of the 60 second reserve) |
| Checks in parallel | the smallest of half the Docker daemon's CPUs, its memory divided by 4 GiB (rounded down) and 4, and at least 1. A daemon that reports no memory is judged by its CPUs. When memory lowers the number, stderr says so; with less than 4 GiB it warns that a container may be stopped for lack of memory. `report.json` holds the number in `run.docker.parallel_checks` and `report.md` shows it |
| Project and tool containers | 2 CPUs, 4 GB memory each, swap equal to the memory limit (none beyond it), log of at most 64 MiB in two files |
| Service containers | 1 CPU, 1 GB memory each, swap equal to the memory limit, log of at most 64 MiB in two files |
| Size of the project that a Run copies (Snapshot), `node_modules` and `.git` not counted | 4 GiB |
| Lockfile and `package.json` read on the host | 16 MiB each |
| YAML or JSON file read to find targets | 16 MiB |
| Patches that the Limitation `kustomize_patches_not_validated` names | 20 paths, then "and N more" (a kustomization file with any number of entries is read in full and keeps only the files of the project that it names) |
| `pnpm-workspace.yaml` read to find the members of a pnpm workspace (a package below a larger one gets the Limitation `files_too_large_to_read`) | 1 MiB |
| Output of one container, per stream (stdout and stderr) | 32 MiB |
| Nesting of a YAML or JSON file that a Check converts or walks | 1,000 levels |
| Test event file of a Suite run, read by `tests.existing` and the repeat runs | 256 MiB |
| One line of a test event file | 1 MiB |
| Env files read for secret-looking values, and the size of each (`env_files_not_read` counts the rest) | 200 files, 1 MiB each |
| Size of an `.npmrc` that is read for secret values (`npmrc_not_fully_read` counts the files cut) | 16 MiB |
| Values of env files and compose `environment` sections that the env rule redacts (`env_values_left_readable` counts the rest) | 10,000 |
| Names of environment variables that the env rule keeps, per kind (left readable, beyond the cap on values, replaced as whole words only, registered), each cut to 256 characters (`report_completeness.redaction.env_names_left_readable` lists them; the Limitation `env_values_left_readable` says how many were not kept) | 10,000 names per kind |
| Steps of a test script that Discovery follows | 200 |
| Value of an `ARG` and image of a `FROM` line, once the defaults of `ARG` are filled in (a value over it stands for nothing, and the Limitation `node_version_not_understood` names a Dockerfile whose Node version this left unread) | 512 characters |
| A dependency range that `package.manifest` judges against the lockfile (`maxRangeBytes`; a longer one is not judged, and the Limitation `lockfile_range_not_judged` counts those whose record is unchanged) | 256 bytes |
| Words of the steps of a package's scripts that `lint.existing` reads to find out whether they ask ESLint for its legacy mode (`maxWalkWords`; the Limitation `eslint_legacy_mode_not_decided` says when it was not enough) | 100,000 |
| Patterns that the brace groups of the test file patterns of one script step expand to | 1,024 |
| Steps of one start command that `modules.cycles` reads to find the production entry points, the steps of the scripts it follows included (`maxStartSteps`; a command that needs more counts as not resolved and is named in `production_entry_points_unknown`) | 2,000 |
| Wrappers (`exec`, `tini`, `dumb-init`, `cross-env`, `dotenv`) in front of each other in one step of a start command (`maxStartWrappers`; a step with more counts as not resolved and is named in `production_entry_points_unknown`) | 8 |
| `sh -c` strings inside each other in one start command (`maxStartNesting`; deeper ones count as not resolved and are named in `production_entry_points_unknown`) | 8 |
| Start commands that `production_entry_points_unknown` lists (`maxUnresolvedStarts`; the message says how many more), each cut at `maxStartCommandBytes` | 10, 200 bytes each |

A lockfile over 16 MiB is not parsed. Every Check that reads it on the host (`package.manifest` for the lockfile part, `security.integrity`, `security.licenses`, `security.dependencies`, `package.install-scripts`, `deps.outdated`, `deps.deprecated` and `sbom.generate`) ends `unsupported` with the reason code `lockfile_too_large` and the reason "the lockfile is larger than 16 MiB"; `package.manifest` still checks `package.json` and ends `partial`. `package.install` and the Checks that need only the installed tree still run. A `package.json` over 16 MiB makes its package `unsupported` with the reason code `manifest_too_large` and the reason "package.json is larger than 16 MiB". A lockfile that is a symbolic link out of the project or no regular file is not read: the same Checks end `unsupported` with `lockfile_unreadable`. The tool parses the lockfile of a package once per Run, however many Checks read it.

Of the output of a container the tool keeps at most 32 MiB per stream and drops the rest. A Check that parses a stream that reached the limit does not read it: it ends `tool_error` with the reason code `tool_output_too_large` and the reason "the tool printed more than 32 MiB", makes no Finding, and keeps the start of the output as the artifacts of an unreadable call (see `tool_output_unreadable` below). A cut stream that the Check does not parse, such as the stderr of a tool whose answer is on stdout, changes nothing. Output of exactly 32 MiB is read as before. The files that a Check reads from a container with `cat` are covered too: a coverage file of c8 over the limit ends `tests.coverage` the same way, the manifest of the installed Mocha does so for `tests.existing`, the `package-lock.json` that `package.install` wrote is not kept and not scanned and the Report holds the Limitation `lockfile_not_produced`, and a Mocha probe of the test files over the limit is the Limitation `test_files_not_resolved`. `runtime.warnings` reads the warnings from the stderr of the test run and ends `tool_error` for a suite whose stderr reached the limit.

A YAML or JSON file that nests deeper than 1,000 levels (a level is one open list or mapping, one array or one object) is not examined by the Checks that convert or walk such a document, when it is a file they would otherwise examine: a JSON Schema file for `schema.compile`, an OpenAPI or Swagger file for `api.lint`, a plain Kubernetes manifest or a kustomization file for `repository.kubernetes`. The Check examines every other file as before and adds one Limitation, `document_too_deep`, with the text "N files nest deeper than 1,000 levels and were not examined" and the paths, at most 20 and then "and N more". A Check whose only target is too deep still applies, so that the Report shows the Limitation. `artifacts.structured` is not affected: it still says whether the file parses, with the parser's limit of 10,000 levels, and a syntax error in a deep file is its Finding as always.

`schema.compile`, `api.lint`, `repository.kubernetes` and `artifacts.structured` find their targets among the same YAML and JSON files. The tool reads and parses each such file once per Run and the four Checks share the answer, so `list-checks` and a Run do not repeat the scan. A YAML or JSON file over 16 MiB is not read; each of the four Checks that would have looked at it names it in the Limitation `files_too_large_to_read`, with the paths, at most 20 and then "and N more". A `.json`, `.yaml` or `.yml` file of 4 MiB or less is read as a possible JSON Schema; one between 4 and 16 MiB is not a schema, and `schema.compile` does not name it.

The copy of the project into the Snapshot counts against the Budget. It looks at the end of the Budget and at Ctrl-C between files and after every 8 MiB of a file. Before it copies anything, the tool adds up the sizes of the files it will copy, and a project of more than 4 GiB without `node_modules` and `.git` is refused with exit code 3 and the message "the project holds N GiB without node_modules and .git; a Run copies it and accepts at most 4 GiB" (a mistaken path such as a home folder would otherwise fill the disk). When the Budget ends during the copy, the tool exits with 3 and the message "the Budget ended while the project was copied", and writes no Report. A Ctrl-C during the copy ends the tool with 130 as an interrupt before the Run started: it says so, writes no Report and leaves no folder. A Ctrl-C during the final comparison with the Original gives a Report with the Limitation `original_not_verified`.

The reporters of the test runners write one line per event into a file in the Run's volume, and the tool reads that file as a stream copied out of the container, not through captured output, so a green Suite of 120,000 tests is counted whole. A line over 1 MiB is skipped and counted, and a file over 256 MiB is read up to 256 MiB. In both cases `tests.existing` is `partial` with the reason code `test_events_incomplete`, and the Limitation `test_events_skipped` gives the number of skipped lines and the bytes that were not read. A gap in the events says nothing about the tests: no Gate `test-run-aborted` is derived from the missing end of the file, a test whose result may be in the gap is left out of the counts and is not reported as `never_run`, and the counts are lower bounds. The repeat runs of `tests.flaky` and `runtime.unhandled-rejections` read their event files the same way; a repeat run with a gap makes the Check `partial` with the same reason code and compares none of the tests that lack a result. A run that really stopped is still reported as before: an event file that is read whole and ends inside a test, with a runner exit code other than 0, is a Gate `test-run-aborted`.

Every per-step limit is also bounded by the remaining Budget. Checks that never started because the Budget ran out are `budget_exhausted`, never passed. When `CI_JOB_TIMEOUT` is set, the job's time limit shortens the Budget too (see [Running in GitLab CI](#running-in-gitlab-ci)).

When a Suite run is stopped by Ctrl-C or by the end of the Budget, the tool still reads what the reporter wrote, so the test results that were written stay in the Report, but it keeps that reading short: it may use up to 10 seconds after an interrupt and up to 20 seconds of the 60 second reserve after the end of the Budget (a minute in a Run that goes on normally), and it does not start the coverage report. `tests.coverage` then ends `cancelled` or `budget_exhausted`. A coverage report that is being built when the Budget ends is stopped by it. So a Report is written inside the reserve, and a Ctrl-C ends the Run within seconds.

The Budget's clock starts with the process, so the Docker setup check, the sweep and the removal of old toolset volumes count against it. A Docker daemon that does not answer a call of the setup check within 30 seconds ends the Run with exit code 3 and the message "the Docker daemon did not answer within 30s"; the report folder the Run created is removed. When a sweep (of Docker resources or of temporary folders) or the removal of old toolset volumes reaches its limit, the tool prints one warning for it and goes on with the Run. When the Budget ends before the first Check starts, stderr says `warning: the Budget ended during Preparation; no Check ran`, the Report holds every Check as `budget_exhausted` and the exit code is 2.

## Running in GitLab CI

The job image needs Node 24 or newer and the Docker CLI. The tool runs next to a `docker:dind` service, reaches Docker through `DOCKER_HOST`, needs no TTY and logs plain lines to stderr. The `node:*-alpine` images take the CLI from Alpine's `docker-cli` package; `git` is optional and lets the Report record the commit.

```yaml
js-prueffactory:
  image: node:24-alpine
  services:
    - docker:dind
  variables:
    DOCKER_HOST: tcp://docker:2375
    DOCKER_TLS_CERTDIR: ""
  before_script:
    - apk add --no-cache docker-cli git
    - npm install --global https://github.com/invia-flights/js-prueffactory/releases/download/main-latest/js-prueffactory.tgz
  script:
    - js-prueffactory test "$CI_PROJECT_DIR" --output-dir "$CI_PROJECT_DIR/.output/js-prueffactory"
  artifacts:
    when: always
    paths:
      - .output/js-prueffactory/
  allow_failure:
    exit_codes: 2   # optional: let incomplete Runs pass, keep failing Runs red
```

The tool only reads CI variables; it never calls GitLab. `CI_JOB_TIMEOUT` (seconds) is counted from the start of the job, which GitLab writes into `CI_JOB_STARTED_AT`: the time left in the job is the timeout minus the time since that start, so a job whose setup took ten minutes has ten minutes less. The Budget is the smaller of the requested Budget (`--budget` or the default) and the time left minus a margin of five minutes, so the Report is written before GitLab kills the job. The Budget line on stderr and `budget_source` in the Report name `ci_job_timeout` when the job limits the Budget and `flag` when a smaller `--budget` wins. When `CI_JOB_STARTED_AT` is missing, is not an ISO 8601 time or lies in the future, the tool counts from its own start and says so on stderr. A result below the smallest Budget of two minutes is a usage error with exit code 3 that names the timeout, the time the job has already used and the margin. A `CI_JOB_TIMEOUT` that is not a number of seconds is ignored with a warning.

## Pinned tools

Every image is an official upstream image pinned by the digest of its multi-arch index, so the same digest works on arm64 and amd64. The tool's own npm packages are pinned by the integrity hashes of a lockfile that ships in the package. The versions live in [`internal/toolset/`](internal/toolset). Every Report carries a toolset version that hashes all of them.

## Working on js-prueffactory

Build and test commands and the project rules are in [AGENTS.md](AGENTS.md). What each project under `testdata/projects/` proves is in [testdata/projects/README.md](testdata/projects/README.md).

```
.github/workflows/
  ci.yml            pre-commit hooks, npm run test:coverage on Node 24 and npm test on Node 26, npm run test:toolset, Docker tests and an osv-scanner scan of package-lock.json for every PR and push to main
  main-build.yml    tests main, packs the tarball, replaces the main-latest prerelease
.pre-commit-config.yaml   the hooks that ci.yml runs too
eslint.config.js, tsconfig.json, .prettierignore   lint, type check and format settings
package.json, package-lock.json   the tool's own dependencies, exactly pinned, and the scripts
assets/images/icon.png  the icon at the top of this README
bin/js-prueffactory.js  the installed command: checks the Node version with internal/cli/node_guard.js, then starts cmd/
cmd/js-prueffactory/    main: wires the process into internal/cli
internal/
  cli/          command front end: flags, output folder, exit code (test seam A)
  engine/       one Run: Snapshot, planning, scheduling, Budget, Services, redaction
  snapshot/     copying and hashing the Original, the unchanged-check
  discovery/    packages, Node versions, test commands, compose Services, file classes
  checks/       the Catalog and one implementation per Check
  checks/js/    small JavaScript helpers that run inside the containers: test reporters, ESLint runner … Those that need the pinned toolset packages are tested without Docker by the `*.toolset.test.ts` files next to the Checks (`npm run test:toolset`)
  checks/config/, checks/data/   pinned tool configurations and data files, read from the package folder
  docker/       thin wrapper over the docker CLI, labels, leftover sweep
  toolset/      the pinned table of images and npm tools
  toolvolume/   cache volumes for the tools and the advisory database
  lockfile/     reading npm lockfiles
  gitstate/     commit and dirty state, read without writing to the repo
  redact/       secret redaction
  resultset/    the in-memory Report, its consistency rules, exit-code mapping
  benchmark/    the scorer: a pure function from results to the score section
  render/       JSON and Markdown rendering, escaping
  schema/       report.schema.json and its validator
  writer/       validating and writing the report folder
  limits/       the time limits of a Run in one table; only tests shorten it (via main's last parameter)
  runid/, progress/
  gocompat/, yamlv3/, jsonschema/, tarwriter/   exact ports of the Go behaviour the Report depends on: encoding, durations, YAML errors and positions, tar bytes (see docs/adr/0005-typescript-on-node.md)
dev/
  ci-readiness.sh   the local GitLab CI check
  pack/             builds js-prueffactory.tgz, stamped with the commit
  reportcheck/      validates a report folder against schema and rules
  toolsettest/      npm run test:toolset: installs the toolset's lockfile into toolset-install/ (git ignores it) and runs the *.toolset.test.ts files
  toolsetupdate/    refreshes pinned digests and checksums
testdata/projects/  made-up projects with deliberate defects
```

The tool was ported from Go to TypeScript without a change of behaviour. The Go answers the tests compare with are kept as JSON next to the tests (`go-*.json`, `*-oracle.json`), and the Go programs that recorded them as plain text (`*.go.txt`). Source comments of the form "Go: `name.go`" name a file of the last Go build, commit `238e07f66d8cafab24ef363cb79e207bd48babd8`. Recording an oracle again needs that commit's Go sources; see [ADR-0005](docs/adr/0005-typescript-on-node.md), which also has the rule for changing what an oracle records.

`dev/ci-readiness.sh` tests the CI setup locally without GitLab. It packs the npm tarball, starts `docker:dind` and a Node container with the Docker CLI, installs the tarball there with `npm install --global`, runs the tool against a testdata project with `DOCKER_HOST=tcp://docker:2375` and no TTY, and checks the exit code, the Report and that nothing was left behind. It needs `npm ci` first.

```sh
dev/ci-readiness.sh                  # clean-mocha
dev/ci-readiness.sh valkey-service   # another project from testdata/projects
ONLY=package.manifest dev/ci-readiness.sh   # run only some Checks (--only)
KEEP=1 dev/ci-readiness.sh           # keep the containers for inspection
```

## License

MIT, see [LICENSE](LICENSE).
