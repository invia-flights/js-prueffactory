import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { call } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import type { Full } from "./suites.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

// Seam A with the stand-in docker (spec 21, ticket 24; finding D9): a NUL byte
// in a compose `environment` value cannot be handed to a container. It used to
// fail every Suite with Services, and the error text held the value. Now
// Discovery rejects the one Service, which is not started, and the others
// start. Every secret here is invented.

// The two halves of the planted value, each long enough to be found anywhere.
const head = "sk_prod_nul_head_7c3e91d5";
const tail = "sk_prod_nul_tail_b20f84a6";
const planted = `${head}\0${tail}`;

const reasonCode = "service_environment_invalid";

const composeFile = `services:
  cache:
    image: valkey/valkey:8.1-alpine
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD: "${head}\\0${tail}"
      POSTGRES_DB: plain
`;

const nodeTest = (what: string): string =>
  `const test = require("node:test");\ntest("${what}", () => {});\n`;

// A project of two packages. The root package needs nothing of the compose
// file; the package in app/ names the Service db as a host in its env file.
function twoPackages(t: TestContext, compose = composeFile): string {
  const script = '{"scripts":{"test":"node --test test/"}}';
  return projectWith(t, {
    "package.json": script,
    "test/a.test.js": nodeTest("root"),
    "app/package.json": script,
    "app/.env": "DB_HOST=db\n",
    "app/test/b.test.js": nodeTest("app"),
    "docker-compose.yml": compose,
  });
}

function runExisting(t: TestContext, project: string): Promise<StandInRun> {
  return standInRun(t, ["test", project, "--only", "tests.existing"]);
}

function fullOf(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", r.stderr);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

/** filesHolding lists the files of the report folder that hold the text. */
function filesHolding(dir: string, text: string): string[] {
  const found: string[] = [];
  const walk = (p: string): void => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, e.name);
      if (e.isDirectory()) walk(q);
      else if (readFileSync(q, "latin1").includes(text)) {
        found.push(relative(dir, q));
      }
    }
  };
  walk(dir);
  return found;
}

test("a NUL byte in a compose environment value stops that Service only, and the value is in no file and on no stream", async (t) => {
  const r = await runExisting(t, twoPackages(t));

  const s = fullOf(r);
  for (const secret of [planted, head, tail]) {
    assert.deepEqual(filesHolding(r.reportDir, secret), [], "report folder");
    assert.ok(!r.stdout.includes(secret), "stdout");
    assert.ok(!r.stderr.includes(secret), "stderr");
  }
  assert.ok(
    !r.docker.lines().some((l) => l.includes(head) || l.includes(tail)),
    "a docker call carried the value",
  );

  // cache starts for the Suite that does not need db; db is never started.
  const cache = s.services.filter((x) => x.compose_service === "cache");
  assert.deepEqual(
    cache.map((x) => x.status),
    ["started"],
    JSON.stringify(s.services),
  );
  assert.equal(cache[0]?.context_ids.length, 1);
  assert.ok(
    !r.docker.created().containers.some((c) => c.includes("-db")),
    "the Service db was created",
  );

  // The Suite of the root package ran (its container was created); only the
  // Suite that needs db ended as blocked, with the reason code and the name.
  const suites = s.checks.filter((c) => c.check_id === "tests.existing");
  const blocked = suites.filter((c) => c.status === "blocked");
  assert.equal(blocked.length, 1, JSON.stringify(suites));
  const [stopped] = blocked;
  assert.ok(stopped);
  assert.equal(stopped.reason_code, reasonCode);
  assert.match(stopped.reason ?? "", /Service db/);
  assert.match(stopped.reason ?? "", /POSTGRES_PASSWORD/);
  const others = suites.filter((c) => c.status !== "blocked");
  assert.equal(others.length, 1);
  const [ran] = others;
  assert.ok(ran);
  assert.notEqual(ran.reason_code, reasonCode);
  assert.notEqual(ran.context_id, stopped.context_id);
  assert.equal(
    s.checks.filter((c) => c.reason_code === "docker_error").length,
    0,
    "no Suite failed on a docker error",
  );
  // The Report names the Service once, with the reason code.
  const limits = s.limitations.filter((l) => l.reason_code === reasonCode);
  assert.equal(limits.length, 1, JSON.stringify(s.limitations));
  assert.match(limits[0]?.message ?? "", /^The Service db is not started: /);
  assert.match(limits[0]?.message ?? "", /POSTGRES_PASSWORD/);
  // The blocked Suite's Service row says the same and has no value.
  const db = s.services.filter((x) => x.compose_service === "db");
  assert.deepEqual(
    db.map((x) => x.status),
    ["blocked"],
  );
  assert.match(db[0]?.reason ?? "", /POSTGRES_PASSWORD/);
});

test("when no Suite refers to the broken Service every Suite runs with the other Services", async (t) => {
  const script = '{"scripts":{"test":"node --test test/"}}';
  const project = projectWith(t, {
    "package.json": script,
    "test/a.test.js": nodeTest("root"),
    "docker-compose.yml": composeFile,
  });

  const r = await runExisting(t, project);

  const s = fullOf(r);
  assert.equal(
    s.checks.filter((c) => c.status === "blocked").length,
    0,
    JSON.stringify(s.checks),
  );
  const rows = s.services.map((x) => [x.compose_service, x.status]);
  assert.deepEqual(rows.sort(), [
    ["cache", "started"],
    ["db", "not_started"],
  ]);
  assert.equal(
    s.limitations.filter((l) => l.reason_code === reasonCode).length,
    1,
  );
});

test("a NUL byte in a name or in a value comes out as the variable's name or the placeholder, never the value", async (t) => {
  const compose = `services:
  db:
    image: postgres:17-alpine
    environment:
      - "BAD\\0NAME=plain"
      - "TOKEN_A=${head}\\0"
      - "TOKEN_B=${tail}\\0"
`;
  const r = await runExisting(t, twoPackages(t, compose));

  const s = fullOf(r);
  const blocked = s.checks.find((c) => c.status === "blocked");
  assert.equal(blocked?.reason_code, reasonCode, r.stderr);
  const reason = blocked.reason ?? "";
  assert.match(reason, /TOKEN_A, TOKEN_B/);
  assert.match(reason, /\(variable name with unusual characters\)/);
  assert.ok(!reason.includes("BAD"), reason);
  for (const secret of [head, tail, "\0"]) {
    assert.deepEqual(filesHolding(r.reportDir, secret), []);
  }
});

test("list-checks shows the Service as not started with the reason code and the variable's name", async (t) => {
  const l = await listChecksJSON(t, twoPackages(t), "--format", "json");

  const db = l.services.find((s) => s.name === "db");
  const cache = l.services.find((s) => s.name === "cache");
  assert.equal(db?.started, false);
  assert.equal(db.reason_code, reasonCode);
  assert.match(db.reason, /POSTGRES_PASSWORD/);
  assert.equal(db.family, "postgres");
  assert.equal(cache?.started, true);
  assert.equal(cache.reason_code, "");
  const text = JSON.stringify(l);
  for (const secret of [head, tail, "\\u0000"]) {
    assert.ok(!text.includes(secret), secret);
  }

  const md = await call(noDocker(t), "list-checks", twoPackages(t));
  assert.equal(md.code, 0, md.stderr);
  const row = md.stdout.split("\n").find((x) => x.startsWith("| `db` |")) ?? "";
  assert.ok(row.includes("not started"), row);
  assert.ok(row.includes("POSTGRES_PASSWORD"), row);
  assert.ok(!md.stdout.includes(head), "the value is in the table");
});
