// Seam A with the stand-in docker: a compose file with an ordinary app service
// does not switch the Gates off, and a compose service that might prepare a
// Service while the tool could not tell is named in the Report (spec
// honest-test-results, ticket 14, finding G1). The project is clean-mocha with
// one failing test and a compose file of the test's own: `db` is a Service the
// Run starts, `app` is the service under test.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { eventsFilePath } from "./event_file.testutil.ts";
import { listChecksJSON } from "./listchecks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { type Full, writeFiles } from "./suites.testutil.ts";

const existing = "tests.existing";
const possible = "possible_init_service";
const testFile = "/work/test/add.test.js";

const failingEvents = [
  {
    ev: "found",
    file: testFile,
    title: "adds",
    fullTitle: "adds",
    suitePath: [],
  },
  {
    ev: "result",
    outcome: "failed",
    duration: 1,
    err: { name: "AssertionError", message: "1 !== 2", stack: "boom" },
    file: testFile,
    title: "adds",
    fullTitle: "adds",
    suitePath: [],
  },
  { ev: "end" },
]
  .map((e) => JSON.stringify(e) + "\n")
  .join("");

// Every Suite of the Run fails the same test, with the runner's exit code 1.
const scenario: Scenario = {
  containers: [
    {
      match: { cmd: "cat /work/node_modules/mocha/package.json" },
      stdout: '{"version":"11.7.0"}',
    },
    { match: { cmd: "mocha.js --reporter" }, exit: 1 },
    {
      match: { name: "events-c-0002" },
      files: { [eventsFilePath]: failingEvents },
    },
  ],
};

const db = "  db:\n    image: postgres:17-alpine\n";

/** run writes the compose services (text after `db`) into clean-mocha and runs tests.existing. */
async function run(
  t: TestContext,
  services: string,
  more: Record<string, string> = {},
): Promise<{ r: StandInRun; s: Full }> {
  const original = copyProject(t, "clean-mocha");
  writeFileSync(
    join(original, "docker-compose.yml"),
    `services:\n${db}${services}`,
  );
  writeFiles(original, more);
  const r = await standInRun(
    t,
    ["test", original, "--only", `package.install,${existing}`],
    scenario,
  );
  assert.notEqual(r.reportDir, "", r.stderr);
  const s = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
  return { r, s };
}

function possibles(s: Full): { message: string; path: string | null }[] {
  return s.limitations.filter((l) => l.reason_code === possible);
}

const app = `  app:
    build: .
    command: nodemon src/server.js
    depends_on: [db]
`;

test("a failing test of a project with an ordinary app service is a Gate and the Run exits 1", async (t) => {
  const { r, s } = await run(t, app);

  const e = s.checks.find((c) => c.check_id === existing && c.selected);
  assert.ok(e, "no tests.existing execution");
  assert.equal(e.status, "completed", String(e.reason));
  assert.equal(e.reason_code, null);
  assert.equal(e.gate, 1);
  assert.deepEqual(
    s.limitations.filter((l) => l.reason_code === "init_service_not_started"),
    [],
  );
  const f = s.findings.find((x) => x.rule_id === "test-failed");
  assert.ok(f, JSON.stringify(s.findings.map((x) => x.rule_id)));
  assert.equal(f.gate, true);
  assert.equal(f.confidence, "confirmed");
  assert.equal(r.code, 1, r.stderr);
});

test("an app service whose command the tool cannot classify is named once as a possible Init service, and marks nothing", async (t) => {
  const { r, s } = await run(
    t,
    `  app:
    build: .
    command: sh -c "npm run migrate && npm start"
    depends_on: [db]
`,
    {
      "package.json": JSON.stringify({
        name: "clean-mocha",
        scripts: { test: "mocha", migrate: "node scripts/migrate.js" },
        devDependencies: { mocha: "^10.8.2" },
      }),
    },
  );

  const found = possibles(s);
  assert.equal(found.length, 1, JSON.stringify(s.limitations));
  assert.equal(
    found[0]?.message,
    "The compose service app may prepare the Service db, but its command gives no sign that it ends by itself, so it was not treated as an Init service.",
  );
  assert.equal(found[0].path, "docker-compose.yml");
  const e = s.checks.find((c) => c.check_id === existing && c.selected);
  assert.equal(e?.status, "completed", String(e?.reason));
  assert.equal(e.gate, 1);
  assert.equal(r.code, 1, r.stderr);
});

test("two packages do not double the Limitation of a possible Init service", async (t) => {
  const { s } = await run(t, app, {
    "other/package.json": JSON.stringify({
      name: "other",
      scripts: { test: "mocha" },
      devDependencies: { mocha: "^10.8.2" },
    }),
    "other/test/other.test.js": "it('x', () => {});\n",
  });

  assert.equal(possibles(s).length, 1, JSON.stringify(s.limitations));
});

test("a readable command without evidence is named as a possible Init service", async (t) => {
  const { s } = await run(
    t,
    `  prepare:
    build: .
    command: npm run prepare-data
    depends_on: [db]
`,
    {
      "package.json": JSON.stringify({
        name: "clean-mocha",
        scripts: { test: "mocha", "prepare-data": "node load.js" },
        devDependencies: { mocha: "^10.8.2" },
      }),
    },
  );

  const found = possibles(s);
  assert.equal(found.length, 1, JSON.stringify(s.limitations));
  assert.ok(found[0]?.message.startsWith("The compose service prepare may"));
});

test("an application service and a test_runner service get no such Limitation", async (t) => {
  const { s } = await run(
    t,
    `  web:
    build: .
    command: npm start
    depends_on: [db]
  tests:
    build: .
    command: npm test
    depends_on: [db]
`,
  );

  assert.deepEqual(possibles(s), [], JSON.stringify(s.limitations));
});

test("a not_classified service that does not depend on a started Service gets none either", async (t) => {
  const { s } = await run(
    t,
    `  proxy:
    build: .
    command: nodemon src/server.js
  worker:
    build: .
    command: nodemon src/worker.js
    depends_on: [proxy]
`,
  );

  assert.deepEqual(possibles(s), [], JSON.stringify(s.limitations));
});

test("in the app-services project only the migrate service is an Init service", async (t) => {
  const original = copyProject(t, "app-services");

  const l = await listChecksJSON(t, original, "--format", "json");

  const classes = Object.fromEntries(
    l.services
      .filter((s) => !s.started)
      .map((s) => [s.name, [s.class, s.evidence]]),
  );
  assert.deepEqual(classes, {
    app: ["not_classified", []],
    worker: ["application", []],
    tests: ["test_runner", []],
    migrate: ["init_service", ["script_name"]],
  });
});

test("a not_classified service with an image that is not the project's own gets none", async (t) => {
  const { s } = await run(
    t,
    `  proxy:
    image: nginx:1.27
    command: nginx -g "daemon off;"
    depends_on: [db]
`,
  );

  assert.deepEqual(possibles(s), [], JSON.stringify(s.limitations));
});
