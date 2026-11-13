// Seam A without a Docker daemon: lint.existing and ESLint's legacy mode, and
// a leftover legacy config (spec 18, finding L3; ticket 09). The stand-in
// docker answers the containers with what the real ESLint printed: the texts
// in internal/checks/testdata/eslint were recorded from ESLint 9.39.5 and
// 10.13.0.
//
// ESLint 9 reads a legacy config only with ESLINT_USE_FLAT_CONFIG=false, which
// a project sets in its own lint script. ESLint 10 has no legacy mode: it
// ignores the variable. That was confirmed by running ESLint 10.13.0 with
// ESLINT_USE_FLAT_CONFIG=false in a folder that has only a .eslintrc.json: it
// exited with 2 and said "ESLint couldn't find an eslint.config.* file."
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { writeTree } from "../checks/checks.testutil.ts";
import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import {
  findingsOf,
  type Full,
  limitationOf,
  oneExecution,
} from "./suites.testutil.ts";

const lintExisting = "lint.existing";
const resultFile = "/jspf-lint/eslint.json";
const variable = "ESLINT_USE_FLAT_CONFIG=false";

const recorded = (name: string): string =>
  readFileSync(
    join(import.meta.dirname, "..", "checks", "testdata", "eslint", name),
    "utf8",
  );

// The JSON that ESLint writes for one error in src/index.js.
const eslintResult = JSON.stringify([
  {
    filePath: "/work/src/index.js",
    messages: [
      {
        ruleId: "no-unused-vars",
        severity: 2,
        message: "'unused' is assigned a value but never used.",
        line: 1,
        column: 7,
        nodeType: "Identifier",
        endLine: 1,
        endColumn: 13,
      },
    ],
    suppressedMessages: [],
    errorCount: 1,
    fatalErrorCount: 0,
    warningCount: 0,
    fixableErrorCount: 0,
    fixableWarningCount: 0,
    usedDeprecatedRules: [],
  },
]);

function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

function artifactText(r: StandInRun, s: Full, name: string): string {
  const a = s.artifacts.find(
    (x) => x.check_id === lintExisting && x.path.endsWith(name),
  );
  assert.ok(a, `no artifact ${name}`);
  return readFileSync(join(r.reportDir, a.path), "utf8");
}

interface Package {
  /** eslint is the range of the dependency. */
  eslint: string;
  scripts?: Record<string, string>;
  /** files are added to the folder. */
  files?: Record<string, string>;
}

/** project writes a package with ESLint and a source file with one unused variable. */
function project(t: TestContext, p: Package): string {
  return writeTree(t, {
    "package.json": JSON.stringify({
      name: "legacy-mode",
      version: "1.0.0",
      private: true,
      scripts: p.scripts ?? {},
      devDependencies: { eslint: p.eslint },
    }),
    "src/index.js": "const unused = 1;\n",
    ...p.files,
  });
}

/**
 * eslintContainers answer the version query, the ESLint run and the copy of
 * the result file. What the run does is stated by the test.
 */
function eslintContainers(
  version: string,
  run: ContainerAnswer,
  files: Record<string, string> = {},
): ContainerAnswer[] {
  return [
    {
      match: { cmd: "node_modules/eslint/package.json" },
      stdout: version + "\n",
    },
    { match: { cmd: "eslint.js --format json" }, ...run },
    { match: { mount: "/jspf-lint:ro" }, files },
  ];
}

/** lintsInLegacyMode is what ESLint 9 answers when it lints with the legacy config. */
const lintsInLegacyMode: ContainerAnswer = { exit: 1 };

/** eslintRun is the `docker create` line of the container that runs ESLint. */
function eslintRun(r: StandInRun): string {
  const run = r.docker
    .lines()
    .filter((l) => l.startsWith("create ") && l.includes("eslint.js --format"));
  assert.equal(run.length, 1, r.docker.lines().join("\n"));
  return run[0] ?? "";
}

const legacyFiles = {
  ".eslintrc.json": '{"rules":{"no-unused-vars":"error"}}',
};

// --- the variable is set ---

const scriptForms: [what: string, scripts: Record<string, string>][] = [
  ["the variable in front of eslint", { lint: `${variable} eslint .` }],
  ["cross-env", { lint: `cross-env ${variable} eslint .` }],
  [
    "a script that reaches eslint through npm run",
    { lint: "npm run lint:eslint", "lint:eslint": `${variable} eslint .` },
  ],
  [
    "the variable in front of npm run",
    { lint: `${variable} npm run lint:eslint`, "lint:eslint": "eslint ." },
  ],
  ["npx", { lint: `${variable} npx eslint .` }],
];

for (const [what, scripts] of scriptForms) {
  test(`ESLint 9 with a legacy config and ${what} in the lint script is linted in legacy mode: no Gate eslint-legacy-config, the lint Finding, and the lint record names the setting`, async (t) => {
    const original = project(t, {
      eslint: "^9.39.0",
      scripts,
      files: legacyFiles,
    });

    const r = await standInRun(t, ["test", original, "--only", lintExisting], {
      containers: eslintContainers("9.39.5", lintsInLegacyMode, {
        [resultFile]: eslintResult,
      }),
    });

    const s = report(r);
    const e = oneExecution(s, lintExisting);
    assert.equal(e.status, "completed", e.reason ?? "");
    const fs = findingsOf(s, lintExisting);
    assert.deepEqual(
      fs.map((f) => [f.rule_id, f.gate]),
      [["no-unused-vars", true]],
      JSON.stringify(fs),
    );
    // The container of ESLint got the variable, as the project's script
    // gives it to its own ESLint.
    assert.ok(eslintRun(r).includes(`--env ${variable}`), eslintRun(r));
    const linters = JSON.parse(artifactText(r, s, "linters.json")) as {
      linters: { name: string; override?: string }[];
    };
    assert.match(
      linters.linters[0]?.override ?? "",
      /ESLINT_USE_FLAT_CONFIG=false/,
    );
    assert.equal(r.code, 1, r.stderr);
    r.docker.assertNothingLeft();
  });
}

// --- the variable is not set ---

test("ESLint 9 with a legacy config and no script that sets the variable keeps the Gate eslint-legacy-config, and the container gets no variable", async (t) => {
  const original = project(t, {
    eslint: "^9.39.0",
    scripts: {
      lint: "eslint .",
      // A script that sets the variable for another program, or to another
      // value, does not ask for legacy mode.
      format: `${variable} prettier --check .`,
      other: "ESLINT_USE_FLAT_CONFIG=true eslint .",
    },
    files: legacyFiles,
  });

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers("9.39.5", {
      exit: 2,
      stderr: recorded("9.39.5-stderr-no-config.txt"),
    }),
  });

  const s = report(r);
  const fs = findingsOf(s, lintExisting);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.rule_id, "eslint-legacy-config");
  assert.equal(fs[0].gate, true);
  assert.equal(fs[0].locations[0]?.path, ".eslintrc.json");
  assert.ok(!eslintRun(r).includes("ESLINT_USE_FLAT_CONFIG"), eslintRun(r));
  const linters = JSON.parse(artifactText(r, s, "linters.json")) as {
    linters: { override?: string }[];
  };
  assert.equal(linters.linters[0]?.override, undefined);
  r.docker.assertNothingLeft();
});

test("ESLint 9 with a flat config next to a leftover legacy config gets no variable, although the lint script sets it", async (t) => {
  const original = project(t, {
    eslint: "^9.39.0",
    scripts: { lint: `${variable} eslint .` },
    files: { ...legacyFiles, "eslint.config.mjs": "export default [];\n" },
  });

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers(
      "9.39.5",
      { exit: 1 },
      {
        [resultFile]: eslintResult,
      },
    ),
  });

  const s = report(r);
  assert.deepEqual(
    findingsOf(s, lintExisting).map((f) => f.rule_id),
    ["no-unused-vars"],
  );
  assert.ok(!eslintRun(r).includes("ESLINT_USE_FLAT_CONFIG"), eslintRun(r));
  r.docker.assertNothingLeft();
});

test("ESLint 10 with only a legacy config keeps the Gate eslint-legacy-config also when the lint script sets the variable, and the container gets no variable (ESLint 10 does not read it)", async (t) => {
  const original = project(t, {
    eslint: "^10.0.0",
    scripts: { lint: `${variable} eslint .` },
    files: legacyFiles,
  });

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers("10.13.0", {
      exit: 2,
      stderr: recorded("10.13.0-stderr-no-config.txt"),
    }),
  });

  const s = report(r);
  const fs = findingsOf(s, lintExisting);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.rule_id, "eslint-legacy-config");
  assert.equal(fs[0].gate, true);
  assert.ok(!eslintRun(r).includes("ESLINT_USE_FLAT_CONFIG"), eslintRun(r));
  r.docker.assertNothingLeft();
});

// --- a leftover legacy config is not blamed ---

// What ESLint 9.39.5 printed for a flat config that cannot be loaded. The
// text of the throwing config names eslint.config.js in its stack, which is
// what made the leftover file the culprit before.
const unloadable: [
  what: string,
  flat: string,
  source: string,
  error: RegExp,
][] = [
  [
    "a syntax error",
    "eslint.config.mjs",
    "9.39.5-stderr-config-syntax-error.txt",
    /SyntaxError: Unexpected token/,
  ],
  [
    "an error that it throws",
    "eslint.config.js",
    "9.39.5-stderr-config-throws.txt",
    /config says no/,
  ],
];

for (const [what, flat, sample, error] of unloadable) {
  test(`a flat config with ${what} next to a leftover .eslintrc.json is the Gate eslint-failed with ESLint's error line, not eslint-legacy-config`, async (t) => {
    const original = project(t, {
      eslint: "^9.39.0",
      files: { ...legacyFiles, [flat]: "export default [;\n" },
    });

    const r = await standInRun(t, ["test", original, "--only", lintExisting], {
      containers: eslintContainers("9.39.5", {
        exit: 2,
        stderr: recorded(sample),
      }),
    });

    const s = report(r);
    const fs = findingsOf(s, lintExisting);
    assert.equal(fs.length, 1, JSON.stringify(fs));
    assert.equal(fs[0]?.rule_id, "eslint-failed");
    assert.equal(fs[0].gate, true);
    assert.match(fs[0].message, error);
    assert.ok(!fs[0].message.includes("ESLint: 9.39.5"), fs[0].message);
    r.docker.assertNothingLeft();
  });
}

// --- the walk of the scripts has a budget, and a budget that runs out says so ---

const notDecided = "eslint_legacy_mode_not_decided";

test("scripts too large to read completely leave the Limitation eslint_legacy_mode_not_decided, and ESLint runs without the variable", async (t) => {
  const steps = Array.from({ length: 100 }, () => "echo hi").join(" && ");
  const scripts: Record<string, string> = {};
  for (let i = 0; i < 700; i++) {
    scripts[`s${String(i)}`] = steps;
  }
  scripts["zz-lint"] = `${variable} eslint .`;
  const original = project(t, {
    eslint: "^9.39.0",
    scripts,
    files: legacyFiles,
  });

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers("9.39.5", {
      exit: 2,
      stderr: recorded("9.39.5-stderr-no-config.txt"),
    }),
  });

  const s = report(r);
  const l = limitationOf(s, notDecided);
  assert.equal(l?.check_id, lintExisting);
  assert.equal(
    l.message,
    "The lint scripts of this package are too large to read completely; whether they ask ESLint for its legacy mode is not decided.",
  );
  assert.ok(!eslintRun(r).includes("ESLINT_USE_FLAT_CONFIG"), eslintRun(r));
  r.docker.assertNothingLeft();
});

test("scripts that the walk reads completely leave no Limitation about the legacy mode", async (t) => {
  const original = project(t, {
    eslint: "^9.39.0",
    scripts: { lint: "eslint ." },
    files: legacyFiles,
  });

  const r = await standInRun(t, ["test", original, "--only", lintExisting], {
    containers: eslintContainers("9.39.5", {
      exit: 2,
      stderr: recorded("9.39.5-stderr-no-config.txt"),
    }),
  });

  assert.equal(limitationOf(report(r), notDecided), undefined);
});
