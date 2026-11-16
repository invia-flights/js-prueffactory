// The table of the File classes that each Check leaves out (spec 19, ticket 23,
// finding P16; spec 25, ticket 03, finding P19). The README's File class table
// says what a class means; this table is where each Check is held to it, and
// the one place that says it: a Check that picks files by class asks
// examinesFileClass, and no Check keeps a list of classes of its own. Its type
// has one entry per Check of the Catalog, so a new Check cannot be added
// without stating its row. The contract test compares the rows of the
// implemented Checks with the README's table "Which File classes each Check
// leaves out", and a scan test fails for a Check that names the class Build
// output itself.
//
// A row lists the classes whose files the Check does not read or report on.
// A Check that picks no project file by class, because its files come from the
// lockfile, a registry, the project's own runner or linter or a fixed path,
// leaves out every class: the class decides nothing for it. The same goes for
// a Check that is not implemented yet.
import { FileClasses, type FileClass } from "../resultset/types.ts";
import type { CheckId } from "./catalog.ts";

/** skipsNone is the row of a Check that examines every File class. */
const skipsNone: readonly FileClass[] = [];
/** skipsEvery is the row of a Check that picks no file by class. */
const skipsEvery: readonly FileClass[] = FileClasses;

/**
 * skippedFileClasses says for every Check which File classes it leaves out.
 *
 * Only `security.secrets`, which looks for secrets in every file, and
 * `quality.size`, which counts the lines of every class, examine every class,
 * Build output among them. Every other Check leaves Build output out: it is
 * generated, and a Finding there is the generator's, not the project's. The
 * Checks of JavaScript and TypeScript read Source code, and the ones that need
 * the tests of a package read Test code as well; the Checks of description and
 * data files read Documentation. The ESLint or Biome of `lint.existing` is the
 * project's own and lints what its configuration says; the Check adds no file
 * to it.
 */
export const skippedFileClasses: Readonly<
  Record<CheckId, readonly FileClass[]>
> = {
  "package.manifest": skipsEvery,
  "artifacts.structured": ["build_output"],
  "syntax.parse": ["build_output"],
  "security.secrets": skipsNone,
  "security.dependencies": skipsEvery,
  "package.install": skipsEvery,
  "tests.existing": skipsEvery,
  "lint.existing": skipsEvery,
  "lint.correctness": ["test_data", "build_output", "documentation"],
  "tests.coverage": ["test_code", "test_data", "build_output"],
  "tests.smells": ["source", "test_data", "build_output", "documentation"],
  "runtime.warnings": skipsEvery,
  "types.javascript": [
    "test_code",
    "test_data",
    "build_output",
    "documentation",
  ],
  "quality.unused": ["test_data", "build_output"],
  "modules.cycles": ["test_data", "build_output"],
  "quality.clones": ["test_data", "build_output", "documentation"],
  "quality.metrics": [
    "test_code",
    "test_data",
    "build_output",
    "documentation",
  ],
  "quality.size": skipsNone,
  "quality.suppressions": ["test_data", "build_output"],
  "security.integrity": skipsEvery,
  "security.licenses": skipsEvery,
  "package.install-scripts": skipsEvery,
  "deps.tree": skipsEvery,
  "deps.engines": ["test_data", "build_output", "documentation"],
  "repository.dockerfile": ["test_data", "build_output"],
  "repository.shell": ["test_data", "build_output"],
  "repository.helm": ["test_data", "build_output"],
  "api.lint": ["test_data", "build_output"],
  "schema.compile": ["build_output"],
  "tests.mutation": skipsEvery,
  "tests.flaky": skipsEvery,
  "runtime.unhandled-rejections": skipsEvery,
  "types.strictness": ["test_data", "build_output", "documentation"],
  "lint.typed": ["test_data", "build_output", "documentation"],
  "security.patterns": [
    "test_code",
    "test_data",
    "build_output",
    "documentation",
  ],
  "security.containers": skipsEvery,
  "deps.outdated": skipsEvery,
  "deps.deprecated": skipsEvery,
  "repository.gitlab-ci": skipsEvery,
  "repository.kubernetes": ["test_data", "build_output"],
  "repository.github-actions": skipsEvery,
  "repository.compose": skipsEvery,
  "schema.drift": skipsEvery,
  "app.lifecycle": skipsEvery,
  "api.fuzz": skipsEvery,
  "api.dast": skipsEvery,
  "sbom.generate": skipsEvery,
};

/** examinesFileClass says whether the Check reads and reports on files of the class. */
export function examinesFileClass(id: CheckId, class_: FileClass): boolean {
  return !skippedFileClasses[id].includes(class_);
}
