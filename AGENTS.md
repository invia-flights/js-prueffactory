# js-prueffactory

TypeScript CLI (Node 24 or newer) that benchmarks a JavaScript project by running pinned linters, scanners and the project's own tests in Docker. User docs and the repository layout are in `README.md`. Before adding or changing a test project, read `testdata/projects/README.md`: what each project proves.

## Commands

```sh
npm ci --ignore-scripts                    # once per clone, and after a change of package-lock.json
npm test                                   # fast tests, no Docker, about half a minute
npm run test:coverage                      # the fast tests with Node's coverage of the tool's sources: prints the table, writes coverage/lcov.info (git ignores it), fails below 97 % lines, 92 % branches, 98 % functions; CI runs it on Node 24
npm run test:toolset                       # the helpers that need the pinned toolset packages (ESLint, Ajv, dependency-cruiser, jscpd), no Docker: installs internal/toolset/npm's lockfile with `npm ci --ignore-scripts` into toolset-install/ (git ignores it; the install is reused until the lockfile changes; the first run needs network), then runs the `*.toolset.test.ts` files; CI runs it on Node 24
npm run test:docker                        # Docker tests, need a Docker daemon; the internal/cli ones alone take ~15 min; `*.serial.docker.test.ts` run afterwards, one at a time
npm run lint                               # ESLint, strict type-checked rules and regexp/no-super-linear-* (a regex that can backtrack badly on project text fails; fix it or justify it on its line), no warnings allowed
npm run format:check                       # Prettier; `npm run format` rewrites
npm run typecheck                          # tsc, no emit
npm run test:golden-update                 # after a renderer change; then review git diff internal/writer/testdata/golden
node dev/reportcheck/main.ts <report-folder>   # validate a report folder (-json-only for --format json)
node dev/toolsetupdate/main.ts -dry-run    # after bumping a tag in internal/toolset/; drop -dry-run to rewrite
npm run pack:tarball                       # js-prueffactory.tgz, stamped with the current commit; refuses uncommitted changes unless `-- --allow-dirty`; plain `npm pack` at the root refuses too
node bin/js-prueffactory.js <command>      # run the sources without packing
pre-commit install                         # once per clone: file hygiene, actionlint, zizmor, ESLint, Prettier, tsc, lockfile check
pre-commit run --all-files                 # every hook on every file, as CI runs it
```

## Rules

- Tests drive Seam A (`main` of `internal/cli/cli.ts`, called in-process with arguments, an environment lookup, streams and an abort signal) or Seam B (hand-built result set → scorer, exit-code mapping, renderers) and assert on what a user sees. A fast test of a whole Run uses the stand-in `docker` of the test kit (`internal/testkit/docker.testutil.ts`, with `standInRun` in `internal/cli/standin_run.testutil.ts` for Seam A): it answers every call from a scenario the test states, records the calls and never talks to a daemon. What `main` cannot show (signals, the entry script, the Node version guard) is tested at the process seam: `startProgram` of `internal/testkit/process.testutil.ts` starts `bin/js-prueffactory.js` as a child process with the stand-in on its PATH (`cmd/js-prueffactory/main.process.test.ts`). A test that needs a time limit in milliseconds (a Check that times out, a Budget that ends) passes a partial table of limits (`internal/limits/limits.ts`) as `main`'s last parameter, or as the `limits` option of `standInRun`; production code passes none and no environment variable changes a limit. A new Check gets a project under `testdata/projects/` that triggers it. The kit fails any test whose Report counts `report_completeness.trusted_text_repaired` above 0 (`standInRun`, `realRun` and the process-seam readers call `assertNoTrustedTextRepair` of `internal/testkit/trusted_text.testutil.ts`; the failure names the Check and the field): a Check that writes project or tool text into a `title`, `message`, `reason` or Limitation message uses a shown-text helper or `redactedQuotedTitle`, `redactedErrorText` or `redactedOneLineTail` of `internal/checks/cut_redacted.ts`. A test that repairs a field on purpose passes `allowTrustedTextRepair: "<its own name>"` and is listed in `trusted_text_rule.test.ts`. `testdata/projects/hostile-names` proves the rule across the Checks.
- Tests use Node's built-in runner (`node:test`, `node:assert/strict`) and sit next to their module as `<name>.test.ts`. Docker-only tests are named `<name>.docker.test.ts`: `npm test` skips them and `npm run test:docker` runs only them. A Docker test that creates or reads a shared cache volume (`jspf-toolset-*`, `jspf-cache-*`) is named `<name>.serial.docker.test.ts`: a Run that starts on the same daemon removes the unused toolset volumes of other versions, so these files run in a second pass, one at a time, after the parallel one. A test that runs a helper of `internal/checks/js` against the pinned toolset packages (`toolsetModules()` and `runHelper()` of `internal/testkit/toolset.testutil.ts`) and needs no Docker is named `<name>.toolset.test.ts`: `npm test` and `npm run test:docker` skip it and `npm run test:toolset` runs only those. A bug in one of these helpers gets its failing test there.
- Coverage is a floor. The thresholds are in the `test:coverage` script of `package.json`. A change that raises a measured value by a whole point raises the matching threshold with it; a change that lowers a threshold says why in its commit message.
- Code is TypeScript in strict mode, ES modules, erasable syntax only (Node runs the sources directly), relative imports with the `.ts` extension. A new runtime dependency needs a reason; the ones in `package.json` are exactly pinned.
- Code that handles project data never spreads an array into a call (`push(...rows)`, `add(...files)`, `Math.max(...xs)`, `String.fromCharCode(...codes)`): V8 overflows the stack at about 120,000 elements and the Check ends as "the Check panicked". `npm run lint` fails on it (`no-restricted-syntax` in `eslint.config.js`; tests are exempt). Append with `appendAll` of `internal/gocompat/append.ts`, or pass the array itself. A call whose spread is a short list that the code builds itself is silenced on its line with the reason.
- Four rules hold for every piece of code that reads the project, and a new Check or reader is written to them. (1) No recursion on depth the project controls: walkers over parsed documents, pattern expanders and value printers use an explicit stack or stop at a fixed depth. (2) No quadratic work without a cap: where work grows with the square of something the project controls, the code is linear or a cap stops it and the Report says what the cap cut. (3) No long step that ignores an interrupt: every loop over project files or project-sized lists watches the Run's signal and gives the event loop a turn at least every 100 ms. (4) A cap always leaves a Limitation: what the tool does not read, expand or keep because of a cap is named in the Report with a fixed code and fixed words, and the cap has its row in the README's limits table. A new reader of project files adds its hostile input to the corpus test `cmd/js-prueffactory/hostile_corpus.process.test.ts`, which runs `list-checks` on every such input through the real program under a 512 MB heap and a 20 second limit.
- Name things with the terms of the README's Terms table (Run, Check, Gate, Finding, Report …) and use them the same way in code, Report text and docs.
- Text of a tool or of the project is redacted before it is cut, and only the helpers of `internal/checks/cut_redacted.ts` cut it: each takes the Run's Redactor (`input.redactor`), replaces the known values, cleans the text and only then keeps a part of it. A Check never cuts such text with `slice` or `cutUTF8`. `internal/checks/cut_redactor_required.test.ts` fails for an exported function of the Checks or the engine that shortens text without a Redactor.
- This repo is public (MIT, GitHub). Every project, host and secret in it is invented. Fake keys use prefixes like `sk_prod_`; GitHub push protection rejects `sk_live_`.
- CI is GitHub Actions only. `ci.yml` runs the pre-commit hooks, `npm run test:coverage` on Node 24 (it keeps the lcov file as an artifact) and `npm test` on Node 26, `npm run test:toolset` on Node 24, the Docker tests and an osv-scanner scan of `package-lock.json` and of the toolset's lockfile (`internal/toolset/npm/package-lock.json`, with the accepted advisories of `osv-scanner.toml`) on every pull request and push to `main`. `main-build.yml` replaces the tarball in the prerelease `main-latest` on every push to `main`. Nothing else here creates, changes or triggers anything in a CI system.
- Code, CLI text, report text and docs are in English.
- `README.md` is the user guide: what the current build does and how to read its Report. Give each implemented Check one table row. Versions, part constants and the Catalog live in `internal/toolset/`, `internal/benchmark/profile.ts` and `list-checks`; link there.
- The `go-*.json` and `*-oracle.json` files under `testdata/` folders are answers recorded from the last Go build and are the oracles of the tests that name them. Their generators (`*.go.txt`) need the Go sources of commit `238e07f66d8cafab24ef363cb79e207bd48babd8`. [ADR-0005](docs/adr/0005-typescript-on-node.md) has the background. The rule for changing what an oracle records:
  - An oracle records what the Go build answered. It stays the proof for every behaviour the tool still wants; keep it and keep its generator.
  - A spec that changes a behaviour on purpose makes the test of that behaviour state the new result itself. The same commit drops the oracle entry and names the spec and the finding in its message.
  - An entry is dropped or kept; nobody changes its recorded answer by hand. An entry for a file that no longer exists is dropped too.
  - When a change touches one field of many entries (the command line of every lint case, the fingerprint of every Benchmark scenario), the test stops comparing that field, states its new value itself and keeps comparing the rest of each entry. The entries stay as recorded.
  - A whole-file pin (the SHA-256 of the reporters, the help text) is replaced the same way: the test asserts the behaviour or states the text itself, and the pin goes in the commit of the first change that needs it gone.
  - New cases for the YAML port and the JSON Schema port come from a standalone Go program that imports only the pinned library, `gopkg.in/yaml.v3` v3.0.1 or `github.com/santhosh-tekuri/jsonschema/v6` v6.0.3, and runs in a module of its own (`go mod init`, `go get <library>@<version>`). It sits next to its oracle file as a `.go.txt` file, and each batch of cases is a new oracle file. It needs no Go sources of the freeze commit. The two programs are `internal/yamlv3/testdata/go-oracle-errors.go.txt` and `internal/jsonschema/testdata/go-oracle-keywords.go.txt`; the header of each says how to build it and how to add a case.

## Bumping a pinned tool

Edit the tag or URL in `internal/toolset/`, run `node dev/toolsetupdate/main.ts` and review the diff, then run the tests that name the tool. One tool has more to do:

- Redocly (`api.lint`): repeat the audit in `internal/checks/config/redocly.yaml` for every rule that the new version adds to its `spec` ruleset and for every OpenAPI version it newly supports. Read the specification text of each version the rule applies to. A rule stays `error` only next to a quoted sentence with MUST, MUST NOT, REQUIRED or SHALL that demands what the rule checks; every other rule is `warn` with a `no requirement:` comment. Set the rule in every version block (a version's setting wins over `rules:`), check by hand that each severity comes out as written, record the audit table in the ticket or pull request, then change the `audited-for-redocly` line: `internal/checks/redocly_config.test.ts` fails until it names the pinned version.

## Changing the toolset's lockfile

`internal/toolset/npm/package-lock.json` pins every npm package that runs inside the containers on a project (ESLint, c8, dependency-cruiser, jscpd and the rest). Its SHA-256 is part of the toolset version, so any change moves the toolset version and the tests that record it. Change it in this order and no other way:

- Edit `internal/toolset/npm/package.json` (a pin or an override), then run `npm install --package-lock-only --ignore-scripts` in `internal/toolset/npm`. Never edit the lockfile by hand and never merge a lockfile from a bot.
- Run `node dev/toolsetupdate/main.ts` for the images, `npm run test:toolset` and the tests that name the changed tools; a test that records the toolset version follows the oracle rule above.
- A Dependabot pull request for `/internal/toolset/npm` (`.github/dependabot.yml`, security updates only) is closed, not merged. Read which package and version it names and make the change with the steps above.
- The `osv-scanner` job scans this lockfile and the root one. An advisory that cannot be fixed yet goes into `osv-scanner.toml` with the reason and an `ignoreUntil` date; when the date passes, the job fails again. To try the scan before pushing, run the image of the job on the working tree: `docker run --rm --volume "$PWD:/work:ro" <image of internal/toolset/osvscanner.ts> scan --config /work/osv-scanner.toml --lockfile /work/package-lock.json --lockfile /work/internal/toolset/npm/package-lock.json`.

### Why `minimatch` is overridden

Both `package.json` files carry `"overrides": { "minimatch": "11.0.1" }`. minimatch 7.0.0 to 10.x have GHSA-g3hv-75wg-m249 (denial of service through globparts amplification), fixed only in 11.0.1. ESLint 10 (`@eslint/config-array`), typescript-eslint, eslint-plugin-sonarjs, type-coverage and glob 13 (mocha, c8's test-exclude) still declare `minimatch ^10`, so without the override `npm ci` installs 10.x and the `osv-scanner` job fails. `npm ls minimatch` shows `overridden` next to the dependents that still ask for 10.x. Remove the override of a file when every dependent accepts 11.0.1 or newer and `npm ls minimatch` there lists no 10.x without it.

## Agent skills

### Issue tracker

Local markdown under `.scratch/<feature>/`: spec in `spec.md`, tickets in `issues/<NN>-<slug>.md` with a `Status:` line near the top, comments appended under `## Comments`. The folder is gitignored.

### Domain docs

Single-context. The terms are in the README's Terms table. New ADRs go in `docs/adr/`.
