// The one list of reason codes: every code that a Check execution or a
// Limitation can carry as `reason_code` in report.json, with one sentence of
// meaning. ReasonCode is derived from the list, so a Check that assigns a code
// the list lacks fails the type check, and the schema's enums and the README's
// section "Reason codes" are compared with it by tests.

/**
 * serviceEnvironmentInvalid is the code of a Service the Run does not start
 * because a name or a value of its `environment` holds a NUL byte. It is also
 * the reason code of a Suite that needs that Service, and the code of the
 * Limitation of the Service.
 */
export const serviceEnvironmentInvalid = "service_environment_invalid";

/**
 * serviceVariableUnresolved is the reason code of a Service that a variable
 * blocks (a variable of its compose entry that nothing answers), and of the
 * Suites that this blocks.
 */
export const serviceVariableUnresolved = "service_variable_unresolved";

/**
 * possibleInitService is the code of the Limitation that names a compose
 * service that might prepare a Service the Run starts while the tool could not
 * tell: its command gives no sign that it ends by itself, so it is no Init
 * service and marks nothing.
 */
export const possibleInitService = "possible_init_service";

/**
 * composeFileUnreadable is the code of the Limitation for a compose file of
 * the project root that was not read, so that the Services it declares are
 * missing from the Run.
 */
export const composeFileUnreadable = "compose_file_unreadable";

/**
 * composeFilesNotUsed is the code of the Limitation that names a compose-named
 * file of the project root that contributed nothing: the base file decides,
 * its override file layers over it, and every other compose file only adds the
 * Services they do not define.
 */
export const composeFilesNotUsed = "compose_files_not_used";

/**
 * composeKeysNotFollowed is the code of the Limitation that names a compose
 * service with the keys `extends`, `env_file` or `profiles`, or a compose file
 * with a top-level `include`: the Run reads the file as written and does not
 * follow these keys.
 */
export const composeKeysNotFollowed = "compose_keys_not_followed";

/**
 * repeatRunIncomplete is the code of a Check that left a run out of its
 * comparison (tests.flaky, runtime.unhandled-rejections), and
 * suiteNotRepeated of one that did not run a Suite again.
 */
export const repeatRunIncomplete = "repeat_run_incomplete";
export const suiteNotRepeated = "suite_not_repeated";

/**
 * testResultsIncomplete is the code of a Suite whose process failed without a
 * failure in its events, and coverageNotWritten of a Suite whose process did
 * not end by itself, so that Node wrote no coverage.
 */
export const testResultsIncomplete = "test_results_incomplete";
export const coverageNotWritten = "coverage_not_written";

/**
 * findingsCut is the code of the Limitation of a Check that cut its Findings
 * at its cap, so that the Report does not hold every Finding the Run found.
 */
export const findingsCut = "findings_cut";

/**
 * yamlComparedAsText is the code of the Limitation of `schema.drift` that
 * names changed YAML files it compared as text, because their values were too
 * large to compare as parsed values once the aliases are expanded.
 */
export const yamlComparedAsText = "yaml_compared_as_text";

/**
 * dockerfileNotRecognized is the code of the Limitation of
 * `repository.dockerfile` that names files with a Dockerfile name that the tool
 * did not take for a Dockerfile: they hold a NUL byte, or have no instruction
 * in their first 64 KiB.
 */
export const dockerfileNotRecognized = "dockerfile_not_recognized";

/**
 * symlinkLoop is the code of the Limitation of a link of the project that
 * leads back to itself, so the Snapshot left it out. symlinkUnreadable is the
 * code of a link that could not be read or resolved (its target cannot be
 * read, or the walk to it fails). A link that leaves the project has
 * `symlink_outside_root` and nothing else does.
 */
export const symlinkLoop = "symlink_loop";
export const symlinkUnreadable = "symlink_unreadable";

/**
 * reasonCodeMeanings is the one list of reason codes: every code that a Check
 * execution or a Limitation can carry in report.json, with one sentence that
 * says what it means for the reader of the Report. The keys are in
 * alphabetical order. ReasonCode, the schema's `reason_code` enums and the
 * README's section "Reason codes" are all this list; a test compares each of
 * them with it. A code that a Check assigns and the list lacks fails
 * `npm run typecheck`.
 */
export const reasonCodeMeanings = {
  advisory_data_not_covering:
    "The lockfile has packages from a registry host that the advisory data does not cover, so a scan that finds nothing for them says nothing.",
  advisory_database_stale:
    "The advisory database used by the scan is older than 24 hours because it could not be refreshed, so recent advisories may be missing.",
  advisory_database_unavailable:
    "The advisory database could not be prepared, so the Checks that need it did not run.",
  biome_vcs_disabled:
    "Biome failed with the project's .git folder missing from the Snapshot, so the adapter ran it again with version control support switched off.",
  biome_version_unsupported:
    "Biome 1.x is not supported, so the Check cannot read its reports and Biome did not run.",
  budget_exhausted:
    "The Run's time Budget ran out before this Check or Suite finished; the results that exist are reported.",
  build_output_skipped:
    "Files in a Build output folder were not examined, because Build output is not the project's own code.",
  build_step_required:
    "The package needs a build step before its JavaScript can run or be checked, so the Check did not examine it.",
  cache_lock_busy:
    "Another Run held the lock of a shared cache volume until the wait ended, so the Check that needs the volume did not run; run it again.",
  cancelled:
    "The Run was cancelled (interrupt signal or abort) before the Check finished.",
  chart_dependencies_not_vendored:
    "A Helm chart has dependencies that are not vendored in its charts folder and the Run has no network access, so the chart was not rendered.",
  chart_not_rendered:
    "A Helm chart could not be rendered, so the Kubernetes manifests it produces were not validated.",
  check_could_not_run_on_some_files:
    "The tool failed on some of the files, so the Check covers only the other files.",
  compose_file_unreadable:
    "A compose file of the project root could not be read, so the Services it declares are missing from the Run.",
  compose_files_not_used:
    "A compose-named file of the project root contributed nothing, because the base file decides and other files only add Services.",
  compose_keys_not_followed:
    "A compose file uses `extends`, `env_file`, `profiles` or `include`, which the Run does not follow, so it reads the file as written.",
  config_suppressions_not_counted:
    "Suppressions set in config files (rule overrides, ignore patterns, compiler options) are not counted in the Suppressions numbers.",
  container_output_lost:
    "The output of the tool's container was lost, so the Check has no result.",
  coverage_location_unavailable:
    "The folder for coverage data could not be prepared, so coverage was not measured.",
  coverage_not_written:
    "The test process did not end by itself, so Node wrote no coverage and none is reported.",
  dependency_cruiser_failed:
    "dependency-cruiser failed, so the module graph and its cycles are not known.",
  dependency_download_failed:
    "A dependency could not download what its install script needs, so the install did not finish.",
  deselected:
    "The Check was left out of the Selection by `--only` or `--exclude`.",
  deselected_by_fast:
    "The Check was left out of the Selection by `--fast`, so the Benchmark has no value for what it measures.",
  docker_error:
    "Docker failed to run the Check's container; this is the Run's environment, not the project.",
  docker_setup_failed:
    "The Run could not set up what the Check needs in Docker (for example a Node image), so the Check did not run.",
  dockerfile_not_recognized:
    "A file with a Dockerfile name was not taken for a Dockerfile because it holds a NUL byte or no instruction in its first 64 KiB.",
  document_too_deep:
    "A JSON or YAML file nests deeper than the Run reads and was left out.",
  env_files_not_read:
    "The Run read only part of the project's env files for secrets, so values in the others may be readable in the Report.",
  env_values_left_readable:
    "The values of some variables in env files were left readable in the Report because they do not look like secrets or are too many to redact.",
  eslint_failed: "ESLint failed to run, so the Check has no lint result.",
  eslint_legacy_mode_not_decided:
    "The lint scripts of the package are too large to read, so whether they ask ESLint for its legacy mode is not decided.",
  file_not_parseable:
    "A file could not be parsed as an API description, so it was not linted.",
  files_not_checked:
    "The Check reached its time limit before it had checked every file; the files it did not check are not covered.",
  files_not_parsed:
    "A linter or scanner could not parse some files and did not examine them.",
  files_not_scanned:
    "Files with glob characters in their names were not scanned, because dependency-cruiser would read the names as patterns.",
  files_rewritten_for_parsing:
    "Files that the semgrep engine cannot parse were scanned a second time from a rewritten copy; the hits of both scans are reported.",
  files_too_large: "Files over the size the Run lints were not linted.",
  files_too_large_to_compare:
    "Changed files were too large to compare, so their drift is not reported.",
  files_too_large_to_read: "Files over the size the Run reads were not read.",
  findings_cut:
    "The Check cut its Findings at its cap, so the Report does not hold every Finding the Run found.",
  flakiness_not_excluded:
    "tests.flaky did not run, so a test that fails in the strict run may be flaky and not affected by the flag.",
  generator_failed:
    "The project's generator script failed, so the files it generates were not compared.",
  generator_not_finished:
    "The project's generator script did not finish within its time limit, so the files it generates were not compared.",
  git_dirty_state_not_read:
    "git was not run on the Original, so the Report does not say whether the working tree is dirty.",
  git_state_unreadable:
    "The Original has a .git entry but no commit could be read from it, so the Report has no commit.",
  gitlab_ci_documents_ignored:
    "A GitLab CI file holds more YAML documents than the Check reads, which are an optional spec header and one pipeline configuration.",
  gitlab_ci_inputs_not_resolved:
    "A GitLab CI file uses `$[[ ... ]]` inputs in its values, which the Check does not resolve, so it reads those values as written.",
  helm_templates_skipped:
    "YAML files in a Helm chart's templates folder were not examined as YAML, because they are templates.",
  helm_values_files_not_rendered:
    "Helm values files that no render used were not rendered, so what they would add is not validated.",
  helper_failed:
    "The Run's own helper for the Check exited with an error, so the Check has no result.",
  image_pull_failed:
    "The Docker image the Check needs could not be pulled; this is the Run's environment, not the project.",
  imports_not_resolved:
    "dependency-cruiser could not resolve some imports (for example path aliases), so a cycle through them is not seen.",
  include_not_resolved:
    "A GitLab CI include needs more than the project's own files (a remote, project or template include, or a variable), so it was not read.",
  includes_over_limit:
    "The Check read as many GitLab CI includes as GitLab allows and followed no more.",
  init_service_not_started:
    "A Suite may use an Init service that the Run does not start, so the Suite may fail for that reason.",
  install_out_of_memory:
    "The install container ran out of memory and was stopped, so the dependencies are not installed.",
  internal_error:
    "The tool itself failed on this Check (a bug); report it with the Run's log.",
  jscpd_failed:
    "jscpd failed on every group of files it scanned, so no clones are reported.",
  kinds_not_validated:
    "Kubernetes resources of kinds that the schemas the Check carries do not cover (custom resources and others) were not validated.",
  knip_failed:
    "Knip failed to run, so unused files, exports and dependencies are not known.",
  knip_second_run_failed:
    "Knip's second run with the files that Mocha loads as entry files did not finish, so files only those files import may be reported as unused.",
  kubernetes_schemas_unavailable:
    "The Kubernetes schemas could not be prepared, so manifests were not validated.",
  kustomize_patches_not_validated:
    "Kustomize patches were left out of validation, so the manifests they change were checked without them.",
  lint_failed_unrecognized:
    "The project's lint run failed with a message the tool does not know, so it does not blame the project.",
  lint_no_files:
    "ESLint found no file to lint with the project's configuration.",
  linter_could_not_run:
    "A linter of the project could not run, so the Check has no result from it.",
  linter_crashed:
    "A rule of the project's linter configuration threw an error, so the files it threw on are not linted.",
  linter_failed: "The project's linter failed to run.",
  lockfile_invalid:
    "The lockfile is not valid for its format; it is a defect of the project.",
  lockfile_not_produced:
    "npm install did not write a usable package-lock.json, so the Checks that need it have nothing to examine.",
  lockfile_range_not_judged:
    "Some version ranges of the lockfile could not be judged, so the Check does not say whether they are met.",
  lockfile_too_large: "The lockfile is larger than the Run reads.",
  lockfile_unreadable:
    "The lockfile could not be prepared for the scan or cannot be used.",
  lockfile_version_unsupported:
    "The lockfile has a version the Run does not read.",
  manifest_link_outside_project:
    "The package.json is a symbolic link to a file outside the project, which the Run does not read.",
  manifest_too_large: "The package.json is larger than the Run reads.",
  measures_cut:
    "Measures were left out because the package has too many functions, so the values cover only part of them.",
  measures_unreadable:
    "Messages of the measuring rules held no number and were left out of the values.",
  missing_registry_credentials:
    "A registry refused the install because the Run passes no credentials except those in the project's own .npmrc.",
  mocha_loaded_files_not_traced:
    "Mocha loads files that Knip cannot see, and the project's own Knip configuration is left alone, so files only they import may be reported as unused.",
  native_build_tools_missing:
    "A dependency builds native code during the install and the Run's image has no build tools for it.",
  network_isolation_not_verifiable:
    "The host reaches no public address, so the probe cannot tell an isolated network from a blocked one.",
  network_not_isolated:
    "A container on the Run's internal Docker network reached a public address, so the Execution phase was not isolated and a passing test may have reached the internet.",
  njsscan_ignore_comments:
    "njsscan's own ignore comments cannot be switched off, so a Finding at the named lines may be missing.",
  no_coverage_output:
    "The test run finished, but no coverage data was written.",
  no_lockfile:
    "The package has no usable lockfile, so the Checks that read it are unsupported.",
  no_package_found:
    "The project has no package.json, so the Run examined no package.",
  no_snapshot: "The Run offered no Snapshot to scan, so the Check did not run.",
  no_test_code:
    "The package has no Test code to examine, so the Check has nothing to lint.",
  no_tests:
    "The package has no test script and no Mocha config file, so there are no tests to run.",
  node_features_not_covered:
    "The pinned eslint-plugin-n does not know the newest Node builtins or syntax, so use of them is not judged.",
  node_runtime_missing:
    "The package Context has no Node runtime to install with, so the install and the Checks that need it did not run.",
  node_version_not_understood:
    "The Node version that the project declares cannot be read as a version, so the Run uses its default.",
  node_version_unsupported:
    "The Node version that the project needs is not one the Run can start.",
  nosemgrep_comments:
    "The semgrep engine inside njsscan honors nosemgrep comments for njsscan's own rules, so a Finding at the named lines may be missing.",
  not_applicable: "The Check has nothing to examine in this Context.",
  notes_truncated:
    "More tests differed between runs than the Report keeps as notes.",
  nothing_examined:
    "No selected Check applies to this project, so the Run examined nothing.",
  npm_failed:
    "npm failed with an error the Run does not recognize, so the install did not finish.",
  npm_ls_failed: "`npm ls` failed, so the dependency tree is not known.",
  npm_missing:
    "`npm --version` failed in the Node image, so npm is not usable in it.",
  npm_sbom_failed: "`npm sbom` failed, so the SBOM was not generated.",
  npmrc_not_fully_read:
    "An .npmrc file is larger than the Run reads for secrets, so a secret after that point may be readable in the Report.",
  open_resources_not_collected:
    "Open resources are not collected for node:test suites, so unclosed handles are not reported.",
  openapi_fragment:
    "A file is a fragment of an OpenAPI description that is linted through the file that references it.",
  original_changed:
    "Paths of the Original changed while the Run was in progress; the Checks ran on the Snapshot.",
  original_not_verified:
    "A folder of the Original could not be read at the end of the Run, so the unchanged-check could not compare what is below it.",
  out_of_memory:
    "The test process ran out of memory, so the tests not yet run are reported as never run.",
  package_json_unreadable:
    "A package.json could not be read as strict JSON, so the package it describes was not examined.",
  package_manager_unsupported:
    "The package uses a package manager other than npm, which the Run does not support.",
  possible_init_service:
    "A compose service might prepare a Service the Run starts, but its command does not say that it ends by itself, so it marks nothing.",
  prerequisite_failed_project:
    "A Check that this Check needs failed because of the project, so this Check did not run.",
  prerequisite_failed_run:
    "A Check that this Check needs failed because of the Run's environment, so this Check did not run.",
  prerequisite_not_run:
    "A Check that this Check needs did not run, so this Check did not run.",
  process_stopped_after_grace:
    "The test process was still running after the tests finished and was stopped; every result was recorded.",
  production_entry_points_unknown:
    "The production entry points of the package are not known, so modules only they reach may be seen as unreachable.",
  project_config_not_loaded:
    "Knip could not load the project's configuration file, so its report may miss what that file would have added.",
  project_knip_config_used:
    "Knip used the project's own configuration, so what that configuration ignores is not reported.",
  project_tsconfig_not_used:
    "Many type errors say that TypeScript cannot find a module or type, so the generated configuration may differ from the project's own tsconfig.",
  read_failed: "A file the Check needs could not be read.",
  registry_unknown_packages:
    "The registry has no data for some packages of the lockfile, so nothing is known about them.",
  registry_unreachable:
    "The registry could not be reached, so the Check has no data from it.",
  remote_ref_not_fetched:
    "A file has a remote `$ref` that cannot be fetched without network access, so what it points to was not linted.",
  repeat_run_failed:
    "A repeated run of the tests did not run or did not finish, so it is left out of the comparison.",
  repeat_run_incomplete:
    "A repeated run of the tests was incomplete, so it is left out of the comparison.",
  report_unreadable:
    "The scanner's report could not be read, so the Check has no result.",
  sbom_entries_incomplete:
    "Packages of the lockfile have no `resolved` URL or no `integrity` hash, so their components in the SBOM are incomplete.",
  scanner_package_mismatch:
    "The scanner saw other packages than the lockfile lists, so the scan may not cover all of them.",
  scanner_saw_no_packages:
    "The scanner found no packages in a lockfile that lists some, so nothing was scanned.",
  schema_files_not_examined:
    "Some JSON Schema files were not examined or not fully loaded, so schema problems in them are not reported.",
  secret_values_not_redacted:
    "Some secret values could not be read, so they are not redacted in the Report; check the Report before you share it.",
  service_environment_invalid:
    "A name or a value of a Service's `environment` holds a NUL byte, so the Run does not start the Service.",
  service_not_ready:
    "A Service started but did not become ready in time, so the Suites that need it did not run.",
  service_not_started:
    "A Suite needs a Service that the Run did not start, so the Suite did not run.",
  service_unavailable:
    "A Service that a Suite needs was not available, so the Check that needs the Suite did not run.",
  service_variable_unresolved:
    "A variable in a Service's configuration could not be resolved, so the Run did not start the Service.",
  service_version_differs:
    "The compose file declares another version of a Service than the pinned one the Run starts.",
  short_secrets_left_readable:
    "Secret values shorter than the minimum length were left readable, because replacing them would garble the Report.",
  special_file:
    "A special file (device, socket or pipe) was left out of the Snapshot.",
  suite_not_repeated:
    "A Suite was not run again, so it is left out of the comparison.",
  symlink_loop:
    "A symbolic link leads back to itself, so the Snapshot left it out.",
  symlink_outside_root:
    "A symbolic link points outside the project and the Run did not follow it.",
  symlink_unreadable:
    "A symbolic link could not be read or resolved, so the Snapshot left it out.",
  templated_files_not_examined:
    "YAML files that are templates were not examined as YAML.",
  test_chain_all_steps_run:
    "The test script chains steps with `&&` and the Run ran every step as its own Suite.",
  test_command_override:
    "The Run changed the test command (for example the NODE_OPTIONS of the test run), so the tests ran differently from the project's own command.",
  test_command_unsupported:
    "The test script is not a plain test runner command (shell syntax, a wrapper script or an npm script), so the Run did not run it.",
  test_counts_lower_bound:
    "The counts of found, never-run and focused tests are lower bounds, because the test run left tests out before the reporter saw them.",
  test_events_incomplete:
    "The Run could not read the whole test event file, so the counts of tests are lower bounds.",
  test_events_skipped:
    "Part of the test event file was not read, so the counts of tests are lower bounds.",
  test_file_classified_as_source:
    "The runner loaded test files that are classified as Source code, so the Checks lint them and count them as production code.",
  test_file_patterns_too_complex:
    "The test file patterns of a test script expand to more than 1,024 patterns and were not used to find test files.",
  test_file_unknown:
    "Some tests have no test file, so no per-file count of the Benchmark includes them.",
  test_files_not_resolved:
    "The probe that finds the test files of a Suite failed, so the Suite's test files are not known.",
  test_process_exited_early:
    "The test process ended itself before the runner finished, so open resources are not reported.",
  test_results_incomplete:
    "The test process failed without a failure in its events, so the results are incomplete.",
  test_runner_not_implemented:
    "The package uses a test runner that the Run does not support yet.",
  test_runner_unsupported:
    "The package uses a test runner that the Run does not run (for example Jest or Vitest).",
  test_runner_version_unsupported:
    "The installed version of the test runner is not one the Run supports.",
  test_script_missing:
    "A test runner is used in a script other than `test`, and the Run runs the `test` script only.",
  test_step_left_out:
    "A step of the test script is not run, because it is not a test or the Run cannot run it.",
  test_wrapper_dropped:
    "The test script starts with a coverage wrapper that is not run, because coverage is measured by tests.coverage.",
  tests_not_counted:
    "A test file reported no test before its process failed, so its tests are not counted.",
  tests_not_run:
    "The test suite did not run, so there is nothing for this Check to compare; tests.existing says why.",
  timeout: "The Check ran into its time limit.",
  tool_failed: "The tool exited with an error, so the Check has no result.",
  tool_output_too_large:
    "The tool printed more than the Run keeps, so the output was cut and the Check has no result.",
  tool_output_unreadable:
    "The output of the tool could not be read, so the Check has no result.",
  toolset_unavailable:
    "The pinned toolset volume could not be prepared, so the Checks that need it did not run.",
  tsc_config_error:
    "tsc reported a problem with the configuration that the Run generated, so the Check has no result.",
  tsc_failed:
    "tsc failed or ran out of memory, so the type errors are not known.",
  type_coverage_failed:
    "type-coverage failed, so the type coverage is not known.",
  unreadable_path:
    "A path of the project could not be read while the Snapshot was taken, so it is missing from the Snapshot.",
  warnings_suppressed:
    "The project's test command switches Node warnings off, so the Check sees only the warnings that get through.",
  warnings_truncated:
    "More distinct warnings were printed than the Report keeps.",
  workspaces_unsupported:
    "The package is a member of a workspace, which the Run does not support.",
  yaml_compared_as_text:
    "Changed YAML files were compared as text, because their values were too large to compare as parsed values once aliases are expanded.",
  yarn_not_supported: "The package uses Yarn, which the Run does not support.",
} as const;

/** ReasonCode is one of the keys of reasonCodeMeanings. */
export type ReasonCode = keyof typeof reasonCodeMeanings;

/** reasonCodes lists every reason code, in alphabetical order. */
export const reasonCodes: readonly ReasonCode[] = Object.keys(
  reasonCodeMeanings,
) as ReasonCode[];

/**
 * isReasonCode says whether a string, as a decoded Report or a test hands it
 * over, is on the list. It returns a boolean and not a type predicate: its
 * callers hold values that the types already call ReasonCode.
 */
export function isReasonCode(code: string): boolean {
  return Object.hasOwn(reasonCodeMeanings, code);
}
