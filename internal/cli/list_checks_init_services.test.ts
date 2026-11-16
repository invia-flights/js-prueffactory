// Seam A without Docker: list-checks shows which compose services the Run does
// not start are Init services (a service that prepares a Service the Run
// starts with the project's own image), with the command, the Services it
// prepares, why its image counts as the project's own and the evidence that
// its command ends by itself. Discovery only reads the files; the Suites it
// marks are tested with the Run (see the project init-service).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { ListedInitService, ListedService } from "../checks/listing.ts";
import {
  listChecksJSON,
  type ListJSON,
  projectWith,
} from "./listchecks.testutil.ts";

// listed lists the project made of the files.
async function listed(
  t: TestContext,
  files: Record<string, string>,
): Promise<ListJSON> {
  return await listChecksJSON(t, projectWith(t, files), "--format", "json");
}

// initNames are the names of the Init services of the listing.
function initNames(l: ListJSON): string[] {
  return l.services.filter((s) => s.init_service !== null).map((s) => s.name);
}

// initOf is what list-checks shows of an Init service: the compose file that
// defines it, its command, the Services it prepares, the criteria and the
// evidence.
function initOf(
  l: ListJSON,
  name: string,
): ListedInitService & Pick<ListedService, "file" | "evidence"> {
  const s = l.services.find((x) => x.name === name);
  assert.ok(
    s?.init_service,
    `${name} is no Init service; have ${initNames(l).join(", ")}`,
  );
  return { file: s.file, evidence: s.evidence, ...s.init_service };
}

const postgres = "  postgres:\n    image: postgres:16\n";

test("a service with a build section that depends on a started Service is an Init service", async (t) => {
  const l = await listed(t, {
    "package.json": "{}",
    "docker-compose.yml": `services:
${postgres}  migrate:
    build: .
    command: ["node", "migrate.js"]
    depends_on: [postgres]
`,
  });
  const s = initOf(l, "migrate");
  assert.deepEqual(s.prepares, ["postgres"]);
  assert.deepEqual(s.criteria, ["build_section"]);
  assert.equal(s.command, "node migrate.js");
  assert.equal(s.file, "docker-compose.yml");
  assert.deepEqual(initNames(l), ["migrate"]);
});

test("a service that names the image of a service with a build section is an Init service", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), ["migrate"]);
  assert.deepEqual(initOf(l, "migrate").criteria, ["image_of_build_service"]);
});

test("an image without a tag is the same image as its latest tag", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), ["migrate"]);
});

test("a service that names the image of the service running a package's start command is an Init service", async (t) => {
  const l = await listed(t, {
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
    initNames(l),
    ["migrate"],
    "the service that runs the start command is the application, not an Init service",
  );
  assert.deepEqual(initOf(l, "migrate").criteria, ["image_of_start_service"]);
});

test("the service that runs the package's main file is the application as well", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), ["migrate"]);
  assert.deepEqual(initOf(l, "migrate").criteria, ["image_of_start_service"]);
});

test("a command that runs an npm script of a package is an Init service whatever the image", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), ["entry", "migrate", "runscript"]);
  for (const name of initNames(l)) {
    const s = initOf(l, name);
    assert.deepEqual(s.criteria, ["package_command"], name);
  }
  assert.equal(initOf(l, "entry").command, "npm run migrate");
  for (const name of initNames(l)) {
    assert.deepEqual(initOf(l, name).evidence, [
      "script_name",
      "migration_tool",
    ]);
  }
});

test("an npm option that takes a value does not hide the script: npm --loglevel silent run migrate", async (t) => {
  const l = await listed(t, {
    "package.json": '{"scripts": {"migrate": "knex migrate:latest"}}',
    "docker-compose.yml": `services:
${postgres}  migrate:
    image: registry.example.invalid/team/unrelated:1
    command: npm --loglevel silent run migrate
    depends_on: [postgres]
`,
  });
  assert.deepEqual(initNames(l), ["migrate"]);
  assert.deepEqual(initOf(l, "migrate").criteria, ["package_command"]);
});

test("a command that runs a node file of a package is an Init service", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), ["absolute", "relative"]);
  assert.deepEqual(initOf(l, "relative").criteria, ["package_command"]);
  assert.deepEqual(initOf(l, "relative").evidence, ["file_name"]);
  assert.deepEqual(initOf(l, "absolute").evidence, ["file_name"]);
});

test("a command that names a script no package has does not make the image the project's own", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), []);
});

test("a service that another service waits for with service_completed_successfully has that evidence, whatever its script is called", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), ["prep"]);
  assert.deepEqual(initOf(l, "prep").evidence, ["completed_successfully"]);
  assert.deepEqual(
    l.services.filter((s) => s.class !== "").map((s) => [s.name, s.class]),
    [
      ["app", "application"],
      ["more", "no_evidence"],
      ["prep", "init_service"],
    ],
  );
});

test("depends_on is read in list form and in map form", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initOf(l, "listed").prepares, ["postgres", "redis"]);
  assert.deepEqual(initOf(l, "mapped").prepares, ["postgres", "redis"]);
});

test("a one-off service that does not depend on a Service the Run starts is no Init service", async (t) => {
  const l = await listed(t, {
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
  assert.deepEqual(initNames(l), []);
});

test("the application is no Init service, however the compose file starts it", async (t) => {
  const l = await listed(t, {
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
    initNames(l),
    [],
    "the Dockerfile's own command, npm start, npm run dev and a start script with a suffix start the service, whether or not a package has the script",
  );
});

test("the compose files are merged before the detection", async (t) => {
  const l = await listed(t, {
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
  const s = initOf(l, "migrate");
  assert.equal(s.file, "docker-compose.yml");
  assert.equal(s.command, "node migrate.js");
});
