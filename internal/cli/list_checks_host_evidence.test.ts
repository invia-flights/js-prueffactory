// Seam A without Docker: list-checks names, for every compose service the Run
// does not start, the packages that use its name as a host, with the file and
// line of the evidence, so a user sees before a Run whether their Suites will
// be marked (spec honest-test-results, ticket 15, findings T6 and G2). A value
// that only equals a service name is no evidence.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { call } from "./cli.testutil.ts";
import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

/** compose is a compose file with the Service `db` the Run starts and one service of the Run's choice that it does not start. */
function compose(...names: string[]): string {
  return (
    "services:\n  db:\n    image: postgres:17-alpine\n" +
    names.map((n) => `  ${n}:\n    build: .\n`).join("")
  );
}

/** usedAs lists [package path, file, line] of the evidence for a service. */
async function usedAs(
  t: TestContext,
  service: string,
  files: Record<string, string>,
): Promise<[string, string, number][]> {
  const dir = projectWith(t, {
    "package.json": '{"scripts":{"test":"mocha"}}',
    "docker-compose.yml": compose(service),
    ...files,
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const s = l.services.find((x) => x.name === service);
  assert.ok(s, `${service} is not listed`);
  assert.equal(s.started, false);
  return s.used_as_host.map((u) => [u.path, u.file, u.line]);
}

const noEvidence: [string, string, string][] = [
  ["POSTGRES_USER=app", "app", ".env"],
  ["NODE_ENV=test", "test", ".env"],
  ['export APP_NAME="app" # app', "app", "config/dev.env"],
  ['export X="app" # app', "app", "config/dev.env"],
  ["DB_NAME='app'", "app", ".env.test"],
  ["TZ=app:UTC", "app", ".env"],
  ["USER_HOST_NAME=app2", "app", ".env"],
  ["APP_HOST=app2", "app", ".env"],
  ["APP_HOST=xapp:5432", "app", ".env"],
  ["APP_HOST=app:", "app", ".env"],
  ["Q=app:port", "app", ".env"],
  ["# APP_HOST=app", "app", ".env"],
];

for (const [line, service, file] of noEvidence) {
  test(`${line} is no evidence for the service ${service}`, async (t) => {
    const found = await usedAs(t, service, { [file]: line + "\n" });

    assert.deepEqual(found, []);
  });
}

const evidence: [string, string, string, number][] = [
  ["REDIS_HOST=cache", "cache", ".env", 1],
  ['export REDIS_HOSTNAME="cache"', "cache", ".env", 1],
  ["REDIS_HOST=cache:6379", "cache", ".env", 1],
  ["DB_ADDR=db2:5432", "db2", ".env", 1],
  ["DB_ADDRESS=db2", "db2", ".env", 1],
  ["SEARCH_SERVER=search", "search", ".env", 1],
  ["SEARCH_ENDPOINT=search:9200", "search", ".env", 1],
  ["CACHE_URL=cache:6379", "cache", ".env", 1],
  ["CACHE_URI=cache", "cache", ".env", 1],
  ["redis_host=cache", "cache", ".env", 1],
  // a name:<port> value counts under any variable
  ["QUEUE=broker:5672", "broker", ".env", 1],
  ["# comment\nQUEUE='broker:5672'", "broker", ".env", 2],
  // a URL host, with and without credentials
  ["S3=http://minio:9000/x", "minio", ".env", 1],
  ["DATABASE=postgres://user:secret@pg2:5432/x", "pg2", ".env", 1],
  ["DATABASE=postgres://user@pg2/x", "pg2", ".env", 1],
];

for (const [line, service, file, at] of evidence) {
  test(`${line.replace("\n", " / ")} is evidence for the service ${service}, shown with file and line`, async (t) => {
    const found = await usedAs(t, service, { [file]: line + "\n" });

    assert.deepEqual(found, [[".", file, at]]);
  });
}

test("a URL host in Test code is evidence, shown with its file and line", async (t) => {
  const found = await usedAs(t, "minio", {
    "test/s3.test.js": "const a = 1;\nconst url = 'http://minio:9000/x';\n",
  });

  assert.deepEqual(found, [[".", "test/s3.test.js", 2]]);
});

test("a name in Test code that is no URL host is no evidence", async (t) => {
  const found = await usedAs(t, "app", {
    "test/a.test.js": "const host = 'app';\nrequire('./app/x');\n",
  });

  assert.deepEqual(found, []);
});

test("the services table names every package that uses the service as a host", async (t) => {
  const dir = projectWith(t, {
    "package.json": '{"scripts":{"test":"mocha"}}',
    "docker-compose.yml": compose("cache"),
    ".env": "REDIS_HOST=cache\n",
    "api/package.json": '{"scripts":{"test":"mocha"}}',
    "api/.env.test": "CACHE_URL=cache:6379\n",
    "web/package.json": '{"scripts":{"test":"mocha"}}',
    "web/.env": "POSTGRES_USER=cache\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");
  const cache = l.services.find((s) => s.name === "cache");
  assert.deepEqual(
    cache?.used_as_host.map((u) => [u.path, u.file, u.line]),
    [
      [".", ".env", 1],
      ["api", "api/.env.test", 1],
    ],
  );
  const r = await call(noDocker(t), "list-checks", dir);
  const row =
    r.stdout.split("\n").find((x) => x.startsWith("| `cache` |")) ?? "";
  assert.ok(row.includes("Used as a host by"), row);
  assert.ok(row.includes("`.env` line 1"), row);
  assert.ok(row.includes("`api/.env.test` line 1"), row);
  assert.ok(!row.includes("web"), row);
});

test("a service the Run starts, and a service with no evidence, name no package", async (t) => {
  const dir = projectWith(t, {
    "package.json": '{"scripts":{"test":"mocha"}}',
    "docker-compose.yml": compose("app"),
    ".env": "DB_HOST=db\nPOSTGRES_USER=app\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  assert.deepEqual(
    l.services.map((s) => [s.name, s.used_as_host]),
    [
      ["app", []],
      ["db", []],
    ],
  );
  const r = await call(noDocker(t), "list-checks", dir);
  assert.ok(!r.stdout.includes("Used as a host"), r.stdout);
});
