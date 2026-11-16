// Seam A without Docker: list-checks says how it classified every compose
// service the Run does not start, and an Init service needs evidence that its
// command ends by itself (spec honest-test-results, G1). A user sees before a
// Run whether their Suites will be marked.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { call } from "./cli.testutil.ts";
import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const db = "  db:\n    image: postgres:17-alpine\n";

interface Shape {
  /** command is the `command` of the `app` service as the compose file reads it, or null for none. */
  command?: string | null;
  /** entrypoint is the `entrypoint` of `app`. */
  entrypoint?: string;
  /** scripts are the scripts of the package.json. */
  scripts?: Record<string, string>;
  /** main is the `main` of the package.json. */
  main?: string;
  /** files are more files of the project. */
  files?: Record<string, string>;
  /** extraServices is compose text after `app`. */
  extraServices?: string;
  /** appImage is the `image:` line of `app`. */
  appImage?: string;
  /** noBuild leaves the `build:` line of `app` out. */
  noBuild?: boolean;
}

function composeOf(s: Shape): string {
  let app = "  app:\n";
  if (s.noBuild !== true) app += "    build: .\n";
  if (s.appImage !== undefined) app += `    image: ${s.appImage}\n`;
  if (s.command !== undefined && s.command !== null) {
    app += `    command: ${JSON.stringify(s.command)}\n`;
  }
  if (s.entrypoint !== undefined) {
    app += `    entrypoint: ${JSON.stringify(s.entrypoint)}\n`;
  }
  app += "    depends_on: [db]\n";
  return "services:\n" + db + app + (s.extraServices ?? "");
}

async function listedApp(t: TestContext, s: Shape) {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      name: "demo",
      ...(s.main === undefined ? {} : { main: s.main }),
      scripts: s.scripts ?? {},
    }),
    "docker-compose.yml": composeOf(s),
    ...s.files,
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const app = l.services.find((x) => x.name === "app");
  assert.ok(app, "app is not listed");
  return { l, app, dir };
}

test("an app service with a nodemon command that depends on a started Service is no Init service", async (t) => {
  const { app } = await listedApp(t, {
    command: "nodemon src/server.js",
    files: { "src/server.js": "" },
  });

  assert.equal(app.started, false);
  assert.equal(app.init_service, null);
  assert.equal(app.class, "not_classified");
  assert.deepEqual(app.evidence, []);
});

test("the Markdown table does not call the nodemon app service an Init service", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "docker-compose.yml": composeOf({ command: "nodemon src/server.js" }),
  });

  const r = await call(noDocker(t), "list-checks", dir);

  assert.equal(r.code, 0, r.stderr);
  const row = r.stdout.split("\n").find((l) => l.startsWith("| `app` |")) ?? "";
  assert.ok(row.includes("not started"), row);
  assert.ok(!row.includes("Init service: runs"), row);
  assert.ok(row.includes("Not an Init service"), row);
  assert.ok(row.includes("not classified"), row);
});

const startScripts = (names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((n) => [n, "node server.js"]));

const application: [string, Shape][] = [
  [
    "npm start with a start script",
    { command: "npm start", scripts: startScripts(["start"]) },
  ],
  ["npm start without a start script", { command: "npm start" }],
  [
    "npm run start",
    { command: "npm run start", scripts: startScripts(["start"]) },
  ],
  [
    "a start script with a suffix",
    { command: "npm run start:prod", scripts: startScripts(["start:prod"]) },
  ],
  ["a start script that no package has", { command: "npm run start:prod" }],
  ["serve", { command: "npm run serve", scripts: startScripts(["serve"]) }],
  [
    "serve with a suffix",
    { command: "npm run serve-docs", scripts: startScripts(["serve-docs"]) },
  ],
  ["dev", { command: "npm run dev", scripts: startScripts(["dev"]) }],
  [
    "dev with a suffix",
    { command: "npm run dev:server", scripts: startScripts(["dev:server"]) },
  ],
  ["watch", { command: "npm run watch", scripts: startScripts(["watch"]) }],
  [
    "watch with a suffix",
    { command: "npm run watch_src", scripts: startScripts(["watch_src"]) },
  ],
  ["worker", { command: "npm run worker", scripts: startScripts(["worker"]) }],
  [
    "worker with a suffix",
    {
      command: "npm run worker:email",
      scripts: startScripts(["worker:email"]),
    },
  ],
  [
    "worker through run-script and options",
    {
      command: "npm run-script --silent worker",
      scripts: startScripts(["worker"]),
    },
  ],
  ["node .", { command: "node ." }],
  [
    "node with a folder",
    { command: "node src", files: { "src/index.js": "" } },
  ],
  [
    "node with a folder and a slash",
    { command: "node ./src/", files: { "src/index.js": "" } },
  ],
  [
    "node with a file without its extension",
    { command: "node server", files: { "server.js": "" } },
  ],
  [
    "node with a file without its extension in a folder",
    { command: "node scripts/migrate", files: { "scripts/migrate.js": "" } },
  ],
  [
    "node --watch with a file",
    { command: "node --watch server.js", files: { "server.js": "" } },
  ],
  ["node --watch without a file", { command: "node --watch" }],
  [
    "node with the main file of the package",
    {
      command: "node src/main.js",
      main: "src/main.js",
      files: { "src/main.js": "" },
    },
  ],
  [
    "node with the file of the start script",
    {
      command: "node ./boot/run.js",
      scripts: { start: "node boot/run.js" },
      files: { "boot/run.js": "" },
    },
  ],
  ["a build service without a command", { command: null }],
];

for (const [name, shape] of application) {
  test(`list-checks classifies ${name} as application`, async (t) => {
    const { app } = await listedApp(t, shape);

    assert.equal(app.class, "application");
    assert.equal(app.init_service, null);
    assert.deepEqual(app.evidence, []);
  });
}

const testRunner: [string, Shape][] = [
  ["npm test", { command: "npm test", scripts: { test: "mocha" } }],
  ["npm run test", { command: "npm run test", scripts: { test: "mocha" } }],
  [
    "a script whose first segment is test",
    { command: "npm run test:unit", scripts: { "test:unit": "mocha" } },
  ],
  [
    "a test script with a dash",
    { command: "npm run test-e2e", scripts: { "test-e2e": "mocha" } },
  ],
  [
    "a test script of another name that nobody defined",
    { command: "npm run test_db" },
  ],
];

for (const [name, shape] of testRunner) {
  test(`list-checks classifies ${name} as test_runner`, async (t) => {
    const { app } = await listedApp(t, shape);

    assert.equal(app.class, "test_runner");
    assert.equal(app.init_service, null);
    assert.deepEqual(app.evidence, []);
  });
}

const notClassified: [string, Shape][] = [
  ["a sh -c line", { command: 'sh -c "npm run migrate"' }],
  ["a shell script", { command: "./migrate.sh" }],
  [
    "an entrypoint script",
    {
      entrypoint: "./docker-entrypoint.sh",
      command: "npm run migrate",
      scripts: { migrate: "node m.js" },
    },
  ],
  [
    "a wait wrapper",
    {
      command: "wait-for-it db:5432 -- npm run migrate",
      scripts: { migrate: "node m.js" },
    },
  ],
  ["nodemon", { command: "nodemon src/server.js" }],
  ["pm2", { command: "pm2-runtime start ecosystem.config.js" }],
  ["yarn start", { command: "yarn start" }],
  [
    "a yarn script that would be a migration",
    { command: "yarn migrate", scripts: { migrate: "knex migrate:latest" } },
  ],
  [
    "a pnpm command",
    {
      command: "pnpm run migrate",
      scripts: { migrate: "knex migrate:latest" },
    },
  ],
  [
    "two commands joined by &&",
    {
      command: "npm run migrate && npm run seed",
      scripts: { migrate: "x", seed: "y" },
    },
  ],
  ["node with inline code", { command: "node -e \"require('./migrate.js')\"" }],
  [
    "a service without a command that names the image of another service",
    {
      noBuild: true,
      appImage: "registry.example.invalid/team/svc:1",
      extraServices:
        "  api:\n    build: .\n    image: registry.example.invalid/team/svc:1\n    command: npm start\n",
    },
  ],
];

for (const [name, shape] of notClassified) {
  test(`list-checks classifies ${name} as not_classified`, async (t) => {
    const { app } = await listedApp(t, shape);

    assert.equal(app.class, "not_classified");
    assert.equal(app.init_service, null);
    assert.deepEqual(app.evidence, []);
  });
}

const waiter = (target: string, condition: string): string =>
  `  waiter:\n    image: registry.example.invalid/team/other:1\n    depends_on:\n      ${target}:\n        condition: ${condition}\n`;

const initServices: [string, Shape, string[]][] = [
  [
    "npm run migrate",
    { command: "npm run migrate", scripts: { migrate: "node m.js" } },
    ["script_name"],
  ],
  [
    "npm run db:seed",
    { command: "npm run db:seed", scripts: { "db:seed": "node s.js" } },
    ["script_name"],
  ],
  [
    "npm run setup-db",
    { command: "npm run setup-db", scripts: { "setup-db": "node s.js" } },
    ["script_name"],
  ],
  [
    "a name with a segment after an underscore",
    {
      command: "npm run run_migrations",
      scripts: { run_migrations: "node s.js" },
    },
    ["script_name"],
  ],
  [
    "a name whose first segment is db",
    { command: "npm run db", scripts: { db: "node s.js" } },
    ["script_name"],
  ],
  [
    "node scripts/migrate.js",
    { command: "node scripts/migrate.js", files: { "scripts/migrate.js": "" } },
    ["file_name"],
  ],
  [
    "node db/init/run.js",
    { command: "node db/init/run.js", files: { "db/init/run.js": "" } },
    ["file_name"],
  ],
  [
    "a node file in a folder named seeds",
    { command: "node ./seeds/run.js", files: { "seeds/run.js": "" } },
    ["file_name"],
  ],
  [
    "a node file that the project does not have",
    { command: "node scripts/migrate.js" },
    ["file_name"],
  ],
  [
    "an npm script of any name that starts knex",
    {
      command: "npm run prepare-data",
      scripts: { "prepare-data": "knex migrate:latest" },
    },
    ["migration_tool"],
  ],
  [
    "an npm script that starts prisma after an assignment",
    {
      command: "npm run prepare-data",
      scripts: { "prepare-data": "NODE_ENV=test prisma migrate deploy" },
    },
    ["migration_tool"],
  ],
  [
    "an npm script that starts node-pg-migrate through npx",
    {
      command: "npm run prepare-data",
      scripts: { "prepare-data": "npx node-pg-migrate up" },
    },
    ["migration_tool"],
  ],
  [
    "a migration name and a migration tool",
    {
      command: "npm run migrate",
      scripts: { migrate: "typeorm migration:run" },
    },
    ["script_name", "migration_tool"],
  ],
  [
    "a service of any script name that another service waits for",
    {
      command: "npm run prepare-data",
      scripts: { "prepare-data": "node prep.js" },
      extraServices: waiter("app", "service_completed_successfully"),
    },
    ["completed_successfully"],
  ],
  [
    "a waited-for migrate script",
    {
      command: "npm run migrate",
      scripts: { migrate: "node m.js" },
      extraServices: waiter("app", "service_completed_successfully"),
    },
    ["completed_successfully", "script_name"],
  ],
];

for (const [name, shape, evidence] of initServices) {
  test(`list-checks shows ${name} as an Init service with its evidence`, async (t) => {
    const { app } = await listedApp(t, shape);

    assert.equal(app.class, "init_service");
    assert.notEqual(app.init_service, null);
    assert.deepEqual(app.init_service?.prepares, ["db"]);
    assert.deepEqual(app.evidence, evidence);
  });
}

test("the Markdown table of an Init service says its evidence in fixed words", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      scripts: { migrate: "knex migrate:latest" },
    }),
    "docker-compose.yml": composeOf({ command: "npm run migrate" }),
  });

  const r = await call(noDocker(t), "list-checks", dir);

  assert.equal(r.code, 0, r.stderr);
  const row = r.stdout.split("\n").find((l) => l.startsWith("| `app` |")) ?? "";
  assert.ok(row.includes("Init service: runs `npm run migrate`"), row);
  assert.ok(row.includes("Evidence that its command ends by itself"), row);
  assert.ok(
    row.includes("the npm script name has a segment of a preparation step"),
    row,
  );
  assert.ok(row.includes("the npm script starts a migration tool"), row);
});

test("a service with a readable command and no evidence is no Init service and the table says so", async (t) => {
  const { app, dir } = await listedApp(t, {
    command: "npm run prepare-data",
    scripts: { "prepare-data": "node prep.js" },
  });

  assert.equal(app.class, "no_evidence");
  assert.equal(app.init_service, null);
  assert.deepEqual(app.evidence, []);
  const r = await call(noDocker(t), "list-checks", dir);
  const row = r.stdout.split("\n").find((l) => l.startsWith("| `app` |")) ?? "";
  assert.ok(row.includes("Not an Init service"), row);
  assert.ok(
    row.includes("no evidence was found that its command ends by itself"),
    row,
  );
});

test("an excluded class wins over evidence", async (t) => {
  const { app } = await listedApp(t, {
    command: "npm run start",
    scripts: { start: "node server.js" },
    extraServices: waiter("app", "service_completed_successfully"),
  });

  assert.equal(app.class, "application");
  assert.equal(app.init_service, null);
  assert.deepEqual(app.evidence, []);
});

test("an excluded class wins over a migration tool in the script", async (t) => {
  const { app } = await listedApp(t, {
    command: "npm run test:db",
    scripts: { "test:db": "knex migrate:latest && mocha" },
  });

  assert.equal(app.class, "test_runner");
  assert.equal(app.init_service, null);
});

test("evidence of a service that prepares no started Service stays visible without an Init service", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({ scripts: { migrate: "node m.js" } }),
    "docker-compose.yml": `services:
${db}  oneoff:
    build: .
    command: npm run migrate
`,
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const oneoff = l.services.find((s) => s.name === "oneoff");
  assert.ok(oneoff);
  assert.equal(oneoff.class, "no_preparation");
  assert.deepEqual(oneoff.evidence, ["script_name"]);
  assert.equal(oneoff.init_service, null);
});

test("a service the Run starts has no class and no evidence", async (t) => {
  const { l } = await listedApp(t, { command: "npm start" });

  const started = l.services.find((s) => s.name === "db");
  assert.ok(started);
  assert.equal(started.started, true);
  assert.equal(started.class, "");
  assert.deepEqual(started.evidence, []);
});

test("a command with unusual characters is shown as code in the table", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      scripts: { "a|b": "knex migrate:latest" },
    }),
    "docker-compose.yml": composeOf({ command: "npm run a|b" }),
  });

  const r = await call(noDocker(t), "list-checks", dir);

  assert.equal(r.code, 0, r.stderr);
  const row = r.stdout.split("\n").find((l) => l.startsWith("| `app` |")) ?? "";
  assert.ok(!/[^\\]\|[^ ]/.test(row.slice(row.indexOf("not started"))), row);
});

test("depends_on conditions are read in the map form only for service_completed_successfully", async (t) => {
  const { app } = await listedApp(t, {
    command: "npm run prepare-data",
    scripts: { "prepare-data": "node prep.js" },
    extraServices: waiter("app", "service_healthy"),
  });

  assert.equal(app.class, "no_evidence");
});

test("the Markdown table says the class and every kind of evidence in fixed words", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      scripts: { start: "node server.js", test: "mocha", "prepare-data": "x" },
    }),
    "scripts/migrate.js": "",
    "docker-compose.yml": `services:
${db}  server:
    build: .
    command: npm start
    depends_on: [db]
  tests:
    build: .
    command: npm test
    depends_on: [db]
  shell:
    build: .
    command: ./run.sh
    depends_on: [db]
  idle:
    build: .
    command: npm run prepare-data
    depends_on: [db]
  file:
    build: .
    command: node scripts/migrate.js
    depends_on: [db]
  waited:
    build: .
    command: npm run prepare-data
    depends_on: [db]
  after:
    image: registry.example.invalid/team/after:1
    depends_on:
      waited:
        condition: service_completed_successfully
  alone:
    build: .
    command: npm run migrate
`,
  });

  const r = await call(noDocker(t), "list-checks", dir);

  assert.equal(r.code, 0, r.stderr);
  const row = (name: string): string =>
    r.stdout.split("\n").find((l) => l.startsWith(`| \`${name}\` |`)) ?? "";
  assert.ok(row("server").includes("its command runs the application"));
  assert.ok(row("tests").includes("its command runs the project's tests"));
  assert.ok(row("shell").includes("so it is not classified"));
  assert.ok(row("idle").includes("no evidence was found"));
  assert.ok(row("file").includes("the file or a folder of the node command"));
  assert.ok(row("waited").includes("service_completed_successfully"));
  assert.ok(row("alone").includes("prepares no Service the Run starts"));
});
