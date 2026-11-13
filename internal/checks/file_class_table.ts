// The table of the File classes that each Check examines (spec 19, ticket 23,
// finding P16). The README's File class table says what a class means; this
// table is where each Check is held to it. Its type has one entry per Check of
// the Catalog, so a new Check cannot be added without stating its row.
//
// A row says for now whether the Check examines Build output. Spec 25 extends
// the rows to every File class. A Check that reads no file content of the
// project (the lockfile and registry Checks, the test runs, the Checks of the
// installed dependencies) says false: it examines no file of any class.
import type { CheckId } from "./catalog.ts";

/**
 * examinesBuildOutput says for every Check whether it reads files of the class
 * Build output (`dist/`, `build/`, `coverage/`, `*.min.js`). Only
 * `security.secrets`, which looks for secrets in every file, and
 * `quality.size`, which counts the lines of every class, do. Every other
 * Check leaves Build output out: it is generated, and a Finding there is the
 * generator's, not the project's. The ESLint or Biome of `lint.existing` is
 * the project's own and lints what its configuration says; the Check adds no
 * Build output file to it.
 */
export const examinesBuildOutput: Readonly<Record<CheckId, boolean>> = {
  "package.manifest": false,
  "artifacts.structured": false,
  "syntax.parse": false,
  "security.secrets": true,
  "security.dependencies": false,
  "package.install": false,
  "tests.existing": false,
  "lint.existing": false,
  "lint.correctness": false,
  "tests.coverage": false,
  "tests.smells": false,
  "runtime.warnings": false,
  "types.javascript": false,
  "quality.unused": false,
  "modules.cycles": false,
  "quality.clones": false,
  "quality.metrics": false,
  "quality.size": true,
  "quality.suppressions": false,
  "security.integrity": false,
  "security.licenses": false,
  "package.install-scripts": false,
  "deps.tree": false,
  "deps.engines": false,
  "repository.dockerfile": false,
  "repository.shell": false,
  "repository.helm": false,
  "api.lint": false,
  "schema.compile": false,
  "tests.mutation": false,
  "tests.flaky": false,
  "runtime.unhandled-rejections": false,
  "types.strictness": false,
  "lint.typed": false,
  "security.patterns": false,
  "security.containers": false,
  "deps.outdated": false,
  "deps.deprecated": false,
  "repository.gitlab-ci": false,
  "repository.kubernetes": false,
  "repository.github-actions": false,
  "repository.compose": false,
  "schema.drift": false,
  "app.lifecycle": false,
  "api.fuzz": false,
  "api.dast": false,
  "sbom.generate": false,
};
