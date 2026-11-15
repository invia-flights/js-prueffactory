// The reason codes a Check execution can end with (the `reason_code` of an
// Execution in report.json). Result.reasonCode takes only these, so a typo
// is a type error and the vocabulary is one list to read. The Report's
// strings are these strings; the schema only says "a non-empty string".

/**
 * serviceEnvironmentInvalid is the code of a Service the Run does not start
 * because a name or a value of its `environment` holds a NUL byte. It is also
 * the reason code of a Suite that needs that Service, and the code of the
 * Limitation of the Service.
 */
export const serviceEnvironmentInvalid = "service_environment_invalid";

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

/** reasonCodes lists every reason code of an execution, in alphabetical order. */
export const reasonCodes = [
  "advisory_database_unavailable",
  "biome_version_unsupported",
  "budget_exhausted",
  "build_step_required",
  "cache_lock_busy",
  "cancelled",
  "chart_dependencies_not_vendored",
  "check_could_not_run_on_some_files",
  composeFileUnreadable,
  composeFilesNotUsed,
  composeKeysNotFollowed,
  "container_output_lost",
  "coverage_location_unavailable",
  "coverage_not_written",
  "dependency_cruiser_failed",
  "dependency_download_failed",
  "docker_error",
  "docker_setup_failed",
  dockerfileNotRecognized,
  "eslint_failed",
  "eslint_legacy_mode_not_decided",
  "files_not_checked",
  "files_not_parsed",
  "files_too_large_to_compare",
  "findings_cut",
  "generator_failed",
  "generator_not_finished",
  "helper_failed",
  "image_pull_failed",
  "include_not_resolved",
  "init_service_not_started",
  "install_out_of_memory",
  "internal_error",
  "jscpd_failed",
  "knip_failed",
  "kubernetes_schemas_unavailable",
  "lint_failed_unrecognized",
  "lint_no_files",
  "linter_could_not_run",
  "linter_crashed",
  "linter_failed",
  "lockfile_invalid",
  "lockfile_range_not_judged",
  "lockfile_too_large",
  "lockfile_unreadable",
  "lockfile_version_unsupported",
  "manifest_link_outside_project",
  "manifest_too_large",
  "missing_registry_credentials",
  "native_build_tools_missing",
  "no_coverage_output",
  "no_lockfile",
  "no_snapshot",
  "no_tests",
  "node_features_not_covered",
  "node_version_not_understood",
  "node_version_unsupported",
  "npm_failed",
  "npm_ls_failed",
  "npm_missing",
  "npm_sbom_failed",
  "out_of_memory",
  "package_json_unreadable",
  "package_manager_unsupported",
  possibleInitService,
  "project_config_not_loaded",
  "read_failed",
  "registry_unreachable",
  "remote_ref_not_fetched",
  "repeat_run_failed",
  "repeat_run_incomplete",
  "report_unreadable",
  "scanner_package_mismatch",
  "scanner_saw_no_packages",
  "schema_files_not_examined",
  serviceEnvironmentInvalid,
  "service_not_ready",
  "service_not_started",
  "service_unavailable",
  "service_variable_unresolved",
  "suite_not_repeated",
  "test_command_unsupported",
  "test_events_incomplete",
  "test_results_incomplete",
  "test_runner_not_implemented",
  "test_runner_unsupported",
  "test_runner_version_unsupported",
  "test_script_missing",
  "timeout",
  "tool_failed",
  "tool_output_too_large",
  "tool_output_unreadable",
  "toolset_unavailable",
  "tsc_config_error",
  "tsc_failed",
  "type_coverage_failed",
  "workspaces_unsupported",
  yamlComparedAsText,
  "yarn_not_supported",
] as const;

/** ReasonCode is one of reasonCodes. */
export type ReasonCode = (typeof reasonCodes)[number];
