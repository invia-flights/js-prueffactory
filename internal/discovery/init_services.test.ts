// Init services: a compose service the Run does not start that prepares a
// Service the Run does start (a migration, a seed) with the project's own
// image. Discovery only reads the files; the Suites it marks are tested with
// the Run (see the project init-service).
import assert from "node:assert/strict";
import { test } from "node:test";

import { project } from "./discovery.testutil.ts";
import type { InitService, Project } from "./discovery.ts";

// initNames are the names of the Init services of the project, sorted.
function initNames(p: Project): string[] {
  return p.initServices.map((s) => s.name);
}

function initOf(p: Project, name: string): InitService {
  const s = p.initServices.find((x) => x.name === name);
  assert.ok(s, `${name} is no Init service; have ${initNames(p).join(", ")}`);
  return s;
}

const postgres = "  postgres:\n    image: postgres:16\n";

test("a service with a build section that depends on a started Service is an Init service", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": `services:
${postgres}  migrate:
    build: .
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`,
  });
  const s = initOf(p, "migrate");
  assert.deepEqual(s.prepares, ["postgres"]);
  assert.deepEqual(s.criteria, ["build_section"]);
  assert.equal(s.command, "node migrate.js");
  assert.equal(s.file, "docker-compose.yml");
  assert.deepEqual(initNames(p), ["migrate"]);
});

test("a service that names the image of a service with a build section is an Init service", () => {
  const p = project({
    "package.json": "{}",
    "docker-compose.yml": `services:
${postgres}  api:
    build: .
    image: registry.example.invalid/team/svc:1.4
    command: ["./serve-api.sh"]
  migrate:
    image: registry.example.invalid/team/svc:1.4
    command: ["node", "migrate.js"]
    depends_on: [postgres]
  other:
    image: registry.example.invalid/team/other:1
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(p), ["migrate"]);
  assert.deepEqual(initOf(p, "migrate").criteria, ["image_of_build_service"]);
});

test("an image without a tag is the same image as its latest tag", () => {
  const p = project({
    "docker-compose.yml": `services:
${postgres}  api:
    build: .
    image: registry.example.invalid/team/svc
    command: ["./serve-api.sh"]
  migrate:
    image: registry.example.invalid/team/svc:latest
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(p), ["migrate"]);
});

test("a service that names the image of the service running a package's start command is an Init service", () => {
  const p = project({
    "package.json": '{"scripts": {"start": "node server.js"}}',
    "docker-compose.yml": `services:
${postgres}  api:
    image: registry.example.invalid/team/svc:1.4
    command: npm start
    depends_on: [postgres]
  migrate:
    image: registry.example.invalid/team/svc:1.4
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`,
  });
  assert.deepEqual(
    initNames(p),
    ["migrate"],
    "the service that runs the start command is the application, not an Init service",
  );
  assert.deepEqual(initOf(p, "migrate").criteria, ["image_of_start_service"]);
});

test("the service that runs the package's main file is the application as well", () => {
  const p = project({
    "package.json": '{"main": "src/server.js"}',
    "src/server.js": "",
    "docker-compose.yml": `services:
${postgres}  api:
    image: registry.example.invalid/team/svc:1
    command: ["node", "./src/server.js"]
    depends_on: [postgres]
  migrate:
    image: registry.example.invalid/team/svc:1
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(p), ["migrate"]);
  assert.deepEqual(initOf(p, "migrate").criteria, ["image_of_start_service"]);
});

test("a command that runs an npm script of a package is an Init service whatever the image", () => {
  const p = project({
    "package.json": '{"scripts": {"migrate": "knex migrate:latest"}}',
    "docker-compose.yml": `services:
${postgres}  migrate:
    image: registry.example.invalid/team/unrelated:1
    command: npm run migrate
    depends_on: [postgres]
  runscript:
    image: registry.example.invalid/team/unrelated:2
    command: ["npm", "run-script", "--silent", "migrate", "--", "--all"]
    depends_on: [postgres]
  entry:
    image: registry.example.invalid/team/unrelated:3
    entrypoint: ["npm", "run"]
    command: migrate
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(p), ["entry", "migrate", "runscript"]);
  for (const name of initNames(p)) {
    const s = initOf(p, name);
    assert.deepEqual(s.criteria, ["package_command"], name);
    assert.equal(s.package, ".", name);
  }
  assert.equal(initOf(p, "entry").command, "npm run migrate");
  for (const name of initNames(p)) {
    assert.deepEqual(initOf(p, name).evidence, [
      "script_name",
      "migration_tool",
    ]);
  }
});

test("an npm option that takes a value does not hide the script: npm --loglevel silent run migrate", () => {
  const p = project({
    "package.json": '{"scripts": {"migrate": "knex migrate:latest"}}',
    "docker-compose.yml": `services:
${postgres}  migrate:
    image: registry.example.invalid/team/unrelated:1
    command: npm --loglevel silent run migrate
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(p), ["migrate"]);
  assert.deepEqual(initOf(p, "migrate").criteria, ["package_command"]);
});

test("a command that runs a node file of a package is an Init service", () => {
  const p = project({
    "package.json": "{}",
    "scripts/migrate.js": "",
    "api/package.json": '{"name":"api"}',
    "api/db/seed.cjs": "",
    "docker-compose.yml": `services:
${postgres}  relative:
    image: registry.example.invalid/team/unrelated:1
    command: node ./scripts/migrate.js
    depends_on: [postgres]
  absolute:
    image: registry.example.invalid/team/unrelated:2
    command: ["node", "--require", "dotenv/config", "/usr/src/app/db/seed.cjs"]
    depends_on: [postgres]
  elsewhere:
    image: registry.example.invalid/team/unrelated:3
    command: node scripts/does-not-exist.js
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(p), ["absolute", "relative"]);
  assert.deepEqual(initOf(p, "relative").criteria, ["package_command"]);
  assert.equal(initOf(p, "relative").package, ".");
  assert.equal(initOf(p, "absolute").package, "api");
  assert.deepEqual(initOf(p, "relative").evidence, ["file_name"]);
  assert.deepEqual(initOf(p, "absolute").evidence, ["file_name"]);
});

test("a command that names a script no package has does not make the image the project's own", () => {
  const p = project({
    "package.json": '{"scripts": {"start": "node server.js"}}',
    "docker-compose.yml": `services:
${postgres}  migrate:
    image: registry.example.invalid/team/unrelated:1
    command: npm run migrate
    depends_on: [postgres]
  inline:
    image: registry.example.invalid/team/unrelated:1
    command: ["node", "-e", "require('./migrate.js')"]
    depends_on: [postgres]
  shell:
    image: registry.example.invalid/team/unrelated:1
    command: sh -c "npm run migrate"
    depends_on: [postgres]
  noshell:
    image: registry.example.invalid/team/unrelated:1
    command: npm run migrate && npm run seed
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(p), []);
});

test("a service that another service waits for with service_completed_successfully has that evidence, whatever its script is called", () => {
  const p = project({
    "package.json":
      '{"scripts": {"prepare-data": "node prep.js", "prepare-more": "node more.js"}}',
    "docker-compose.yml": `services:
${postgres}  prep:
    build: .
    command: npm run prepare-data
    depends_on: [postgres]
  more:
    build: .
    command: npm run prepare-more
    depends_on: [postgres]
  app:
    image: registry.example.invalid/team/app:1
    command: npm start
    depends_on:
      prep:
        condition: service_completed_successfully
      more:
        condition: service_started
`,
  });
  assert.deepEqual(initNames(p), ["prep"]);
  assert.deepEqual(initOf(p, "prep").evidence, ["completed_successfully"]);
  assert.deepEqual(
    p.serviceClasses.map((c) => [c.name, c.class]),
    [
      ["app", "application"],
      ["more", "no_evidence"],
      ["prep", "init_service"],
    ],
  );
});

test("depends_on is read in list form and in map form", () => {
  const p = project({
    "docker-compose.yml": `services:
  postgres:
    image: postgres:16
  redis:
    image: valkey/valkey:8.1-alpine
  listed:
    build: .
    command: ["node", "a-migrate.js"]
    depends_on:
      - redis
      - postgres
  mapped:
    build: .
    command: ["node", "b-migrate.js"]
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_started
`,
  });
  assert.deepEqual(initOf(p, "listed").prepares, ["postgres", "redis"]);
  assert.deepEqual(initOf(p, "mapped").prepares, ["postgres", "redis"]);
});

test("a one-off service that does not depend on a Service the Run starts is no Init service", () => {
  const p = project({
    "package.json": '{"scripts": {"migrate": "node m.js"}}',
    "docker-compose.yml": `services:
${postgres}  oneoff:
    build: .
    command: npm run migrate
  waits:
    build: .
    command: npm run migrate
    depends_on: [proxy, oneoff, waits]
  proxy:
    image: nginx:1.27
`,
  });
  assert.deepEqual(initNames(p), []);
});

test("the application is no Init service, however the compose file starts it", () => {
  const p = project({
    "package.json": '{"scripts": {"start": "node server.js", "dev": "x"}}',
    "docker-compose.yml": `services:
  postgres:
    image: postgres:16
  app:
    build: .
    depends_on: [postgres]
  web:
    build: .
    command: npm run dev
    depends_on: [postgres]
  prod:
    build: .
    command: npm run start:prod
    depends_on: [postgres]
`,
  });
  assert.deepEqual(
    initNames(p),
    [],
    "the Dockerfile's own command, npm start, npm run dev and a start script with a suffix start the service, whether or not a package has the script",
  );
});

test("the compose files are merged before the detection", () => {
  const p = project({
    "docker-compose.yml": `services:
${postgres}  migrate:
    build: .
`,
    "docker-compose.override.yml": `services:
  migrate:
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`,
  });
  const s = initOf(p, "migrate");
  assert.equal(s.file, "docker-compose.yml");
  assert.equal(s.command, "node migrate.js");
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
