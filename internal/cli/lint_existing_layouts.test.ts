// Seam A without a Docker daemon: lint.existing on the layouts that projects
// have (spec 23, L15; ticket 17). list-checks shows what the Check will do
// with each project, and the stand-in docker answers the linters' containers
// for the Reports of the layouts where the tool's own mapping decides the
// result: a linter that is configured and not installed, and an ESLint whose
// configuration throws. The layouts where the real linter decides (both
// linters in one package, a configuration in a parent folder, `eslintConfig`
// in package.json) are in lint_existing_layouts.docker.test.ts.
//
// The text of ESLint 9.39.5 for a configuration that throws was recorded by
// running `node node_modules/eslint/bin/eslint.js --format json .` in a copy
// of eslint-config-throws after `npm ci`; ESLint exited with 2 and printed
// that text on stderr and nothing on stdout.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { lintersOf } from "../checks/lint_existing.ts";
import {
  applicabilityAt,
  listChecksJSON,
  testdataProject,
} from "./listchecks.testutil.ts";
import { writeTree } from "../checks/checks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { findingsOf, type Full, oneExecution } from "./suites.testutil.ts";

const lintExisting = "lint.existing";

function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

// started are the names of the containers the Run made, without the prefix.
function started(r: StandInRun): string[] {
  const prefix = `jspf-${r.runID}-`;
  return r.docker
    .created()
    .containers.map((n) => (n.startsWith(prefix) ? n.slice(prefix.length) : n));
}

// linterOf is what the Check finds in the package at path of a test project:
// which linters the manifest names and which ESLint configuration it found.
function linterOf(project: string, path = ".") {
  const root = testdataProject(project);
  const pkg = discover(root).packages.find((p) => p.path === path);
  assert.ok(pkg, `${project} has no package ${path}`);
  return lintersOf(root, pkg);
}

// --- list-checks ---

const layouts: [project: string, path: string, expected: object][] = [
  [
    "eslint-not-installed",
    ".",
    { eslint: true, biome: false, eslintConfigured: true, legacyESLint: "" },
  ],
  [
    "biome-not-installed",
    ".",
    { eslint: false, biome: true, eslintConfigured: false, legacyESLint: "" },
  ],
  [
    "eslint-config-throws",
    ".",
    { eslint: true, biome: false, eslintConfigured: true, legacyESLint: "" },
  ],
  [
    "eslint-and-biome",
    ".",
    { eslint: true, biome: true, eslintConfigured: true, legacyESLint: "" },
  ],
  [
    // The flat configuration is in the project root, one folder up.
    "eslint-parent-config",
    "app",
    { eslint: true, biome: false, eslintConfigured: true, legacyESLint: "" },
  ],
  [
    "eslint-config-in-package-json",
    ".",
    {
      eslint: true,
      biome: false,
      eslintConfigured: true,
      legacyESLint: "package.json",
    },
  ],
];

for (const [project, path, expected] of layouts) {
  test(`list-checks shows lint.existing applicable for ${project}, and the Check finds the linters and the configuration the project has`, async (t) => {
    const l = await listChecksJSON(
      t,
      testdataProject(project),
      "--format",
      "json",
    );

    assert.deepEqual(applicabilityAt(l, lintExisting, "package", path), [
      "applicable",
      "",
    ]);
    // list-checks does not name the linter; the Check's own reading of the
    // project does, and it decides what runs.
    assert.deepEqual({ ...linterOf(project, path) }, expected);
  });
}

test("list-checks shows lint.existing not applicable for the root package of eslint-parent-config, which has no linter of its own", async (t) => {
  const l = await listChecksJSON(
    t,
    testdataProject("eslint-parent-config"),
    "--format",
    "json",
  );

  const [state, reason] = applicabilityAt(l, lintExisting, "package", ".");
  assert.equal(state, "not_applicable");
  assert.match(reason, /neither ESLint nor Biome as a dependency/);
});

test("list-checks shows lint.existing applicable for a package below a folder that holds the legacy config, and not applicable when the only file is .eslintrc.bak (spec 18, L6, L3)", async (t) => {
  const shared = writeTree(t, {
    "package.json": '{"name":"root"}',
    ".eslintrc.json": "{}\n",
    "packages/a/package.json": '{"devDependencies":{"eslint":"^9.0.0"}}',
    "packages/a/index.js": "1;\n",
  });
  const leftover = writeTree(t, {
    "package.json": '{"name":"root"}',
    "packages/a/package.json": '{"devDependencies":{"eslint":"^9.0.0"}}',
    "packages/a/.eslintrc.bak": "{}\n",
    "packages/a/index.js": "1;\n",
  });

  const l = await listChecksJSON(t, shared, "--format", "json");
  assert.deepEqual(applicabilityAt(l, lintExisting, "package", "packages/a"), [
    "applicable",
    "",
  ]);

  const none = await listChecksJSON(t, leftover, "--format", "json");
  const [state, reason] = applicabilityAt(
    none,
    lintExisting,
    "package",
    "packages/a",
  );
  assert.equal(state, "not_applicable");
  assert.match(reason, /ESLint is a dependency, but there is no ESLint config/);
});

// --- Reports, with the stand-in docker ---

test("a Biome that the package lists and the install did not leave is the Gate biome-not-installed at package.json, and Biome never runs", async (t) => {
  const original = copyProject(t, "biome-not-installed");

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: [
      {
        match: { cmd: "node_modules/@biomejs/biome/package.json" },
        exit: 1,
        stderr:
          "Error: Cannot find module './node_modules/@biomejs/biome/package.json'\n",
      },
    ],
  });

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "completed");
  assert.equal(e.outcome, "failed");
  assert.equal(e.gate, 1);
  const fs = findingsOf(s, lintExisting);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  const f = fs[0];
  assert.equal(f?.rule_id, "biome-not-installed");
  assert.equal(f.gate, true);
  assert.equal(f.severity, "error");
  assert.equal(f.confidence, "confirmed");
  assert.equal(f.title, "biome is a dependency but not installed");
  assert.equal(f.locations[0]?.path, "package.json");
  assert.ok(
    f.message.includes("node_modules/@biomejs/biome` is not there"),
    f.message,
  );
  // Only the version query ran: no lint container started.
  assert.ok(started(r).some((n) => n.startsWith("lintversion-biome-")));
  assert.deepEqual(
    started(r).filter((n) => n.startsWith("lint-")),
    [],
  );
  assert.equal(r.code, 1);
  r.docker.assertNothingLeft();
});

test("an ESLint that the package lists and the install did not leave is the Gate eslint-not-installed at package.json, and ESLint never runs", async (t) => {
  const original = copyProject(t, "eslint-not-installed");

  // The container of the version query exits 0 and prints nothing, which is
  // the stand-in's default answer: a version that is no version is as good
  // as a package that is not there (the Biome test has it exit 1).
  const r = await standInRun(t, ["test", original, "--only", lintExisting]);

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  const fs = findingsOf(s, lintExisting);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  const f = fs[0];
  assert.equal(f?.rule_id, "eslint-not-installed");
  assert.equal(f.gate, true);
  assert.equal(f.severity, "error");
  assert.equal(f.title, "eslint is a dependency but not installed");
  assert.equal(f.locations[0]?.path, "package.json");
  assert.ok(f.message.includes("node_modules/eslint` is not there"), f.message);
  assert.ok(started(r).some((n) => n.startsWith("lintversion-eslint-")));
  assert.deepEqual(
    started(r).filter((n) => n.startsWith("lint-")),
    [],
  );
  assert.equal(r.code, 1);
  r.docker.assertNothingLeft();
});

const eslintCrash = `
Oops! Something went wrong! :(

ESLint: 9.39.5

Error: Cannot find module './config/settings.json'
Require stack:
- /work/eslint.config.js
    at Module._resolveFilename (node:internal/modules/cjs/loader:1569:15)
    at Module._load (node:internal/modules/cjs/loader:1346:5)
    at require (node:internal/modules/helpers:196:16)
    at Object.<anonymous> (/work/eslint.config.js:2:18)
`;

test("an ESLint whose configuration throws is the Gate eslint-failed with ESLint's own text as Evidence", async (t) => {
  const original = copyProject(t, "eslint-config-throws");

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: [
      {
        match: { cmd: "node_modules/eslint/package.json" },
        stdout: "9.39.5\n",
      },
      {
        match: { cmd: "eslint.js --format json" },
        exit: 2,
        stderr: eslintCrash,
      },
    ],
  });

  const s = report(r);
  const e = oneExecution(s, lintExisting);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  assert.equal(e.tool?.name, "eslint");
  assert.equal(e.tool.version, "9.39.5");
  assert.equal(e.tool.exit_code, 2);
  const fs = findingsOf(s, lintExisting);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  const f = fs[0];
  assert.equal(f?.rule_id, "eslint-failed");
  assert.equal(f.gate, true);
  assert.equal(f.severity, "error");
  assert.equal(f.title, "ESLint failed with the project's configuration");
  assert.equal(f.locations[0]?.path, "package.json");
  // The message names ESLint's error line, not its "Oops!" banner and not its
  // version line (spec 18, L4: it ended with "ESLint: 9.39.5" before).
  assert.ok(
    f.message.endsWith(
      "ESLint 9.39.5 exited with 2, its code for a configuration or internal error: Error: Cannot find module './config/settings.json'",
    ),
    f.message,
  );
  assert.equal(f.evidence[0]?.kind, "tool_output");
  assert.equal(f.evidence[0].trust, "untrusted_data");
  assert.ok(
    f.evidence[0].text.includes("Cannot find module './config/settings.json'"),
    f.evidence[0].text,
  );
  assert.ok(f.evidence[0].text.includes("ESLint: 9.39.5"), f.evidence[0].text);
  assert.equal(r.code, 1);
  r.docker.assertNothingLeft();
});
