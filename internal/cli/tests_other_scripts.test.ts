// Seam A without Docker: a runner anywhere in the package is seen (spec 17,
// finding G9). A package with tests the tool does not run is unsupported and
// names the runner and the place, and is never skipped silently.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import type { ListedTests } from "../checks/listing.ts";
import {
  listChecksJSON,
  projectWith,
  rowOf,
  shownReason,
} from "./listchecks.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const lock = '{"lockfileVersion":3,"packages":{}}';

function manifest(extra: Record<string, unknown>): string {
  return JSON.stringify({ name: "demo", ...extra });
}

interface Listed {
  tests: ListedTests | null;
  // applicability and reason of each Check that reads the test command.
  checks: Map<string, [string, string]>;
}

const dependentChecks = [
  "tests.existing",
  "tests.coverage",
  "tests.flaky",
  "runtime.warnings",
  "runtime.unhandled-rejections",
];

async function listed(
  t: TestContext,
  files: Record<string, string>,
): Promise<Listed> {
  const l = await listChecksJSON(
    t,
    projectWith(t, { "package-lock.json": lock, ...files }),
    "--format",
    "json",
  );
  const tests =
    l.contexts.find((c) => c.kind === "package" && c.path === ".")?.tests ??
    null;
  const checks = new Map<string, [string, string]>();
  for (const id of dependentChecks) {
    const a = rowOf(l, id).applicability.find((x) => x.kind === "package");
    checks.set(id, [
      a?.applicability ?? "(none)",
      a === undefined ? "(none)" : shownReason(a),
    ]);
  }
  return { tests, checks };
}

// unsupportedOf asserts the package is unsupported and returns its code and
// reason; every Check that depends on the test command shows the same state
// and reason as tests.existing.
async function unsupportedOf(
  t: TestContext,
  files: Record<string, string>,
): Promise<{ code: string; reason: string }> {
  const { tests, checks } = await listed(t, files);
  assert.ok(tests?.unsupported, "the package reads as having no tests");
  assert.deepEqual(tests.suites, []);
  const want = checks.get("tests.existing");
  assert.equal(want?.[0], "applicable");
  assert.equal(want[1], "unsupported: " + tests.unsupported.reason);
  for (const id of dependentChecks) {
    assert.deepEqual(checks.get(id), want, `${id} differs from tests.existing`);
  }
  return tests.unsupported;
}

test("Jest in test:unit with a config file and no test script is unsupported, not skipped", async (t) => {
  const u = await unsupportedOf(t, {
    "package.json": manifest({ scripts: { "test:unit": "jest" } }),
    "jest.config.js": "module.exports = {};\n",
  });
  assert.equal(u.code, "test_runner_unsupported");
  assert.ok(u.reason.includes("Jest, in the script test:unit"), u.reason);
  assert.ok(u.reason.includes("Jest, in the file jest.config.js"), u.reason);
  assert.ok(!u.reason.includes("no test script and no Mocha"), u.reason);
});

describe("a runner the tool refuses is named with the place it was found", () => {
  const cases: [string, Record<string, string>, string, string][] = [
    [
      "Jest as the runner word of another script",
      { "package.json": manifest({ scripts: { "test:ci": "jest --ci" } }) },
      "Jest",
      "the script test:ci",
    ],
    [
      "Jest behind a wrapper and an assignment",
      {
        "package.json": manifest({
          scripts: { cov: "NODE_ENV=test c8 jest" },
        }),
      },
      "Jest",
      "the script cov",
    ],
    [
      "a Jest config file alone",
      {
        "package.json": manifest({}),
        "jest.config.ts": "export default {};\n",
      },
      "Jest",
      "the file jest.config.ts",
    ],
    [
      "the jest key of package.json alone",
      { "package.json": manifest({ jest: { testEnvironment: "node" } }) },
      "Jest",
      "the jest key of package.json",
    ],
    [
      "Vitest as the runner word of another script",
      { "package.json": manifest({ scripts: { "unit:run": "vitest run" } }) },
      "Vitest",
      "the script unit:run",
    ],
    [
      "a Vitest config file alone",
      {
        "package.json": manifest({}),
        "vitest.config.mts": "export default {};\n",
      },
      "Vitest",
      "the file vitest.config.mts",
    ],
    [
      "npm's placeholder test script does not hide a runner elsewhere",
      {
        "package.json": manifest({
          scripts: {
            test: 'echo "Error: no test specified" && exit 1',
            "test:unit": "jest",
          },
        }),
      },
      "Jest",
      "the script test:unit",
    ],
  ];
  for (const [name, files, runner, place] of cases) {
    test(name, async (t) => {
      const u = await unsupportedOf(t, files);
      assert.equal(u.code, "test_runner_unsupported");
      assert.ok(u.reason.includes(`${runner}, in ${place}`), u.reason);
    });
  }
});

describe("Mocha and node --test in another script read test_script_missing", () => {
  test("Mocha only in test:unit", async (t) => {
    const u = await unsupportedOf(t, {
      "package.json": manifest({ scripts: { "test:unit": "mocha test/" } }),
    });
    assert.equal(u.code, "test_script_missing");
    assert.ok(u.reason.includes("runs the `test` script only"), u.reason);
    assert.ok(u.reason.includes("test:unit"), u.reason);
  });

  test("node --test only in test:node", async (t) => {
    const u = await unsupportedOf(t, {
      "package.json": manifest({
        scripts: { "test:node": "node --test test/" },
      }),
    });
    assert.equal(u.code, "test_script_missing");
    assert.ok(u.reason.includes("runs the `test` script only"), u.reason);
    assert.ok(u.reason.includes("test:node"), u.reason);
  });

  test("every script that holds a runner is named, the others are not", async (t) => {
    const u = await unsupportedOf(t, {
      "package.json": manifest({
        scripts: {
          "test:unit": "mocha test/unit",
          "test:node": "node --test test/node",
          "test:api": "c8 mocha test/api",
          lint: "eslint .",
          build: "tsc",
        },
      }),
    });
    assert.equal(u.code, "test_script_missing");
    for (const name of ["test:unit", "test:node", "test:api"]) {
      assert.ok(u.reason.includes(name), `${name} missing: ${u.reason}`);
    }
    assert.ok(!u.reason.includes("lint"), u.reason);
    assert.ok(!u.reason.includes("build"), u.reason);
  });

  test("a node step without --test is a script of the project, not a runner", async (t) => {
    const { tests } = await listed(t, {
      "package.json": manifest({
        scripts: { "test:run": "node test/run.js --test", serve: "node ." },
      }),
    });
    assert.equal(tests, null);
  });
});

describe("a mocha key in package.json is a Mocha config", () => {
  test("it gives a Mocha Suite, as a .mocharc file does", async (t) => {
    const key = await listed(t, {
      "package.json": manifest({ mocha: { spec: ["test/*.js"] } }),
    });
    const file = await listed(t, {
      "package.json": manifest({}),
      ".mocharc.json": '{"spec":["test/*.js"]}',
    });
    assert.ok(key.tests);
    assert.equal(key.tests.unsupported, null);
    assert.equal(key.tests.suites.length, 1);
    assert.equal(key.tests.suites[0]?.runner, "mocha");
    assert.equal(key.tests.suites[0].origin, "package.json");
    assert.ok(file.tests);
    assert.equal(file.tests.suites[0]?.runner, "mocha");
    assert.equal(file.tests.suites[0].origin, ".mocharc.json");
    assert.equal(key.checks.get("tests.existing")?.[0], "unknown");
    assert.deepEqual(
      key.checks.get("tests.existing"),
      file.checks.get("tests.existing"),
    );
  });

  test("a mocha key that is no object is no config", async (t) => {
    const { tests } = await listed(t, {
      "package.json": manifest({ mocha: "yes" }),
    });
    assert.equal(tests, null);
  });
});

describe("a package that is read as before", () => {
  test("a usable test script wins whatever the other scripts hold", async (t) => {
    const { tests, checks } = await listed(t, {
      "package.json": manifest({
        scripts: { test: "mocha", "test:unit": "jest", e2e: "vitest" },
      }),
      "jest.config.js": "module.exports = {};\n",
    });
    assert.equal(tests?.unsupported, null);
    assert.equal(tests.suites.length, 1);
    assert.equal(tests.suites[0]?.origin, "scripts.test");
    assert.equal(checks.get("tests.existing")?.[0], "unknown");
  });

  test("a .mocharc file wins over a runner in another script", async (t) => {
    const { tests } = await listed(t, {
      "package.json": manifest({ scripts: { "test:unit": "jest" } }),
      ".mocharc.json": "{}",
    });
    assert.equal(tests?.unsupported, null);
    assert.equal(tests.suites[0]?.origin, ".mocharc.json");
  });

  test("a package with no runner anywhere stays not_applicable", async (t) => {
    const { tests, checks } = await listed(t, {
      "package.json": manifest({
        scripts: { start: "node .", lint: "eslint .", build: "tsc" },
      }),
    });
    assert.equal(tests, null);
    for (const id of dependentChecks) {
      assert.equal(checks.get(id)?.[0], "not_applicable", id);
      assert.ok(checks.get(id)?.[1].includes("no test script"), id);
    }
  });
});

test("a script name with Markdown or control characters reaches the reason through the shown-text rules", async (t) => {
  const name = "te**st**\u001b[31m:unit](x)";
  const u = await unsupportedOf(t, {
    "package.json": manifest({ scripts: { [name]: "jest" } }),
  });
  assert.equal(u.code, "test_runner_unsupported");
  assert.ok(u.reason.includes("Jest, in the script "), u.reason);
  assert.ok(!u.reason.includes("**"), u.reason);
  assert.ok(!u.reason.includes("\u001b"), u.reason);
  assert.ok(!u.reason.includes("]("), u.reason);
});

describe("a Run reports the package as unsupported", () => {
  const cases: [string, Record<string, string>, string, string][] = [
    [
      "Jest in test:unit",
      {
        "package.json": manifest({ scripts: { "test:unit": "jest" } }),
        "jest.config.js": "module.exports = {};\n",
      },
      "test_runner_unsupported",
      "Jest, in the script test:unit",
    ],
    [
      "Mocha in test:unit",
      { "package.json": manifest({ scripts: { "test:unit": "mocha" } }) },
      "test_script_missing",
      "runs the `test` script only",
    ],
  ];
  for (const [name, files, code, text] of cases) {
    test(name, async (t) => {
      const r = await standInRun(t, [
        "test",
        projectWith(t, { "package-lock.json": lock, ...files }),
        "--only",
        "tests.existing",
      ]);
      const raw = JSON.parse(
        readFileSync(join(r.reportDir, "report.json"), "utf8"),
      ) as {
        checks: {
          check_id: string;
          status: string;
          reason_code: string | null;
          reason: string | null;
        }[];
      };
      const e = raw.checks.find((c) => c.check_id === "tests.existing");
      assert.equal(e?.status, "unsupported");
      assert.equal(e.reason_code, code);
      assert.ok(e.reason?.includes(text), e.reason ?? "");
      assert.equal(r.code, 2, r.stderr);
    });
  }
});
