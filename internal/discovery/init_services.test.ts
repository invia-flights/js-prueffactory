// Init services, as far as list-checks does not show them: the package whose
// script or file an Init service runs, and the packages whose Suites may use
// the prepared Service. The Init services themselves (command, prepared
// Services, criteria, evidence, class) are tested through list-checks in
// internal/cli/list_checks_init_services.test.ts. Discovery only reads the
// files; the Suites it marks are tested with the Run (see the project
// init-service).
import assert from "node:assert/strict";
import { test } from "node:test";

import { project } from "./discovery.testutil.ts";
import type { InitService, Project } from "./discovery.ts";

function initOf(p: Project, name: string): InitService {
  const s = p.initServices.find((x) => x.name === name);
  assert.ok(
    s,
    `${name} is no Init service; have ${p.initServices.map((x) => x.name).join(", ")}`,
  );
  return s;
}

const postgres = "  postgres:\n    image: postgres:16\n";

test("the package of an Init service is the one whose script or file its command runs", () => {
  const p = project({
    "package.json": '{"scripts": {"migrate": "knex migrate:latest"}}',
    "scripts/migrate.js": "",
    "api/package.json": '{"name":"api"}',
    "api/db/seed.cjs": "",
    "docker-compose.yml": `services:
${postgres}  script:
    image: registry.example.invalid/team/unrelated:1
    command: npm run migrate
    depends_on: [postgres]
  relative:
    image: registry.example.invalid/team/unrelated:2
    command: node ./scripts/migrate.js
    depends_on: [postgres]
  absolute:
    image: registry.example.invalid/team/unrelated:3
    command: ["node", "--require", "dotenv/config", "/usr/src/app/db/seed.cjs"]
    depends_on: [postgres]
`,
  });
  assert.equal(initOf(p, "script").package, ".");
  assert.equal(initOf(p, "relative").package, ".");
  assert.equal(initOf(p, "absolute").package, "api");
});

// --- the packages whose Suites may use the prepared Service ---

const composeWithInit = `services:
${postgres}  migrate:
    build: .
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`;

function packageAt(p: Project, path: string): Project["packages"][number] {
  const pkg = p.packages.find((x) => x.path === path);
  assert.ok(pkg, `no package ${path}`);
  return pkg;
}

test("a package whose env file names the prepared Service as a host is marked with the reference", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithInit,
    "test/.test.env": "PORT=1\nDATABASE_URL=postgres://u@postgres:5432/db\n",
  });
  assert.deepEqual(packageAt(p, ".").initServiceRefs, [
    {
      initService: "migrate",
      services: ["postgres"],
      file: "test/.test.env",
      line: 2,
    },
  ]);
});

test("Test code that names the prepared Service as a URL host marks the package too", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithInit,
    "test/db.test.js": "const url = 'postgres://postgres:5432/db'\n",
  });
  assert.deepEqual(packageAt(p, ".").initServiceRefs, [
    {
      initService: "migrate",
      services: ["postgres"],
      file: "test/db.test.js",
      line: 1,
    },
  ]);
});

test("only the packages that name the prepared Service are marked", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithInit,
    "api/package.json": '{"name":"api"}',
    "api/.env.test": "DB=postgres://postgres/db\n",
    "web/package.json": '{"name":"web"}',
    "web/.env.test": "API=http://localhost:3000\n",
  });
  assert.deepEqual(packageAt(p, "api").initServiceRefs, [
    {
      initService: "migrate",
      services: ["postgres"],
      file: "api/.env.test",
      line: 1,
    },
  ]);
  assert.deepEqual(packageAt(p, "web").initServiceRefs, []);
  assert.deepEqual(packageAt(p, ".").initServiceRefs, []);
});

test("when no package names the prepared Service, every package is marked without a reference", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": composeWithInit,
    "api/package.json": '{"name":"api"}',
    "web/package.json": '{"name":"web"}',
  });
  const every = [
    { initService: "migrate", services: ["postgres"], file: "", line: 0 },
  ];
  for (const path of [".", "api", "web"]) {
    assert.deepEqual(packageAt(p, path).initServiceRefs, every, path);
  }
});

test("a package refers to the Services of an Init service that it names, not to the other ones", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": `services:
  postgres:
    image: postgres:16
  redis:
    image: valkey/valkey:8.1-alpine
  migrate:
    build: .
    command: ["node", "migrate.js"]
    depends_on: [postgres, redis]
`,
    ".env.test": "CACHE=redis://redis:6379\n",
  });
  assert.deepEqual(packageAt(p, ".").initServiceRefs, [
    {
      initService: "migrate",
      services: ["redis"],
      file: ".env.test",
      line: 1,
    },
  ]);
});

test("a project without an Init service marks no package", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": `services:\n${postgres}`,
    "test/.test.env": "DATABASE_URL=postgres://u@postgres:5432/db\n",
  });
  assert.deepEqual(packageAt(p, ".").initServiceRefs, []);
});
