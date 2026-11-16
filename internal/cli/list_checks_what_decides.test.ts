// Seam A without Docker (spec 22, ticket 17; finding G12): list-checks shows
// what Discovery holds and what will decide the Run: a compose file that could
// not be read, a Service that is blocked by a variable nothing answers, the
// File classes and the Services of a package, and the Suites that the blocked
// Service stops.
import assert from "node:assert/strict";
import { test } from "node:test";

import { call } from "./cli.testutil.ts";
import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const mochaPackage = JSON.stringify({
  name: "demo",
  scripts: { test: "mocha" },
  devDependencies: { mocha: "10.0.0" },
});

/** markdownOf is the Markdown output of list-checks, split into lines. */
async function markdownOf(
  t: Parameters<typeof noDocker>[0],
  dir: string,
): Promise<string[]> {
  const r = await call(noDocker(t), "list-checks", dir);
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.split("\n");
}

test("an invalid compose file is listed with its path, its first error and the line, and no Services table stands in its place", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "compose.yaml": "services:\n  - db\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  assert.deepEqual(l.compose_problems, [
    {
      path: "compose.yaml",
      line: 2,
      error: "`cannot unmarshal !!seq into the mapping of services`",
      more: 0,
    },
  ]);
  assert.deepEqual(l.services, []);
  const md = await markdownOf(t, dir);
  assert.ok(!md.includes("Compose services:"), "an empty Services table");
  const at = md.indexOf("Compose files that could not be read:");
  assert.ok(at >= 0, md.join("\n"));
  const row = md.slice(at).find((x) => x.startsWith("| `compose.yaml`")) ?? "";
  assert.ok(row.includes("| 2 |"), row);
  assert.ok(row.includes("cannot unmarshal !!seq"), row);
});

test("the error of an invalid compose file that quotes hostile text stays one safe table cell", async (t) => {
  const key = "a`b|c ![x](http://e.x) <b>";
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "compose.yaml": `services:\n  web:\n    image: redis:7\n  "${key}":\n    image: redis:7\n  "${key}":\n    image: redis:7\n`,
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const [problem] = l.compose_problems;
  assert.ok(problem);
  assert.equal(problem.line, 6);
  assert.ok(problem.error.startsWith("``"), problem.error);
  const md = await markdownOf(t, dir);
  const at = md.indexOf("Compose files that could not be read:");
  const rows = md.slice(at + 4).filter((x) => x.startsWith("|"));
  assert.equal(rows.length, 1, md.join("\n"));
  const [row] = rows;
  assert.ok(row);
  // Four cells, whatever the pipe in the key does, and the text of the key
  // stands in a code span of its own, where a link or HTML is no markup.
  assert.equal(row.replace(/\\\|/g, "").split("|").length, 6, row);
  const cells = row.split(/(?<!\\)\|/).map((c) => c.trim());
  assert.ok(cells[3]?.startsWith("``") && cells[3].endsWith("``"), row);
});

test("a compose file with more than one error says how many more there are", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "compose.yaml":
      "services:\n  a: {image: x}\n  a: {image: x}\n  b: {image: x}\n  b: {image: x}\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const [problem] = l.compose_problems;
  assert.ok(problem);
  assert.equal(problem.line, 3);
  assert.equal(problem.more, 1);
});

test("a compose file that is too large to read is listed with the cause and no line", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "compose.yaml": "services: {}\n" + "# padding\n".repeat(110_000),
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  assert.deepEqual(l.compose_problems, [
    {
      path: "compose.yaml",
      line: 0,
      error: "it is larger than 1048576 bytes",
      more: 0,
    },
  ]);
  const md = await markdownOf(t, dir);
  const row = md.find((x) => x.startsWith("| `compose.yaml`")) ?? "";
  assert.ok(row.includes("| - | it is larger than 1048576 bytes | 0 |"), row);
});

test("a project whose compose files are valid has no compose problems", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "compose.yaml": "services:\n  cache:\n    image: redis:7\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  assert.deepEqual(l.compose_problems, []);
  const md = await markdownOf(t, dir);
  assert.ok(!md.includes("Compose files that could not be read:"));
});

const unresolvedCompose =
  "services:\n  db:\n    image: postgres:16\n    environment:\n      POSTGRES_PASSWORD: ${DB_PASSWORD}\n      POSTGRES_USER: ${PG_USER}\n";

test("a Service with a variable that nothing answers is blocked, with the variable's name, and the Suite that the Run would block says so", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "docker-compose.yml": unresolvedCompose,
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const db = l.services.find((s) => s.name === "db");
  assert.ok(db);
  assert.equal(db.blocked, true);
  assert.equal(db.started, false);
  assert.deepEqual(db.unresolved, ["DB_PASSWORD", "PG_USER"]);
  assert.equal(db.reason_code, "service_variable_unresolved");
  assert.ok(db.reason.includes("PG_USER"), db.reason);
  const pkg = l.contexts.find((c) => c.kind === "package");
  const suite = pkg?.tests?.suites[0];
  assert.ok(suite);
  assert.equal(suite.blocked?.reason_code, "service_variable_unresolved");
  assert.equal(
    suite.blocked.reason,
    "Service db needs DB_PASSWORD, PG_USER, and neither the project's .env file nor a default in the compose file answers",
  );
  const md = await markdownOf(t, dir);
  const row = md.find((x) => x.startsWith("| `db`")) ?? "";
  assert.ok(row.includes("| blocked |"), row);
  assert.ok(row.includes("PG_USER"), row);
  const suiteRow =
    md.find((x) => x.startsWith("| C-0002 | `scripts.test`")) ?? "";
  assert.ok(suiteRow.includes("blocked"), suiteRow);
  assert.ok(suiteRow.includes("DB_PASSWORD"), suiteRow);
});

test("a Service whose variable the .env file answers is started and blocks no Suite", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "docker-compose.yml":
      "services:\n  db:\n    image: postgres:16\n    environment:\n      POSTGRES_USER: ${PG_USER}\n",
    ".env": "PG_USER=app\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const db = l.services.find((s) => s.name === "db");
  assert.ok(db);
  assert.equal(db.blocked, false);
  assert.equal(db.started, true);
  assert.deepEqual(db.unresolved, []);
  const pkg = l.contexts.find((c) => c.kind === "package");
  assert.equal(pkg?.tests?.suites[0]?.blocked, null);
});

test("a package whose tests the tool refuses has no blocked Suite, as the Run reports it unsupported first", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      name: "demo",
      scripts: { test: "jest" },
    }),
    "docker-compose.yml": unresolvedCompose,
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const pkg = l.contexts.find((c) => c.kind === "package");
  assert.equal(pkg?.tests?.suites.length ?? 0, 0);
});

test("per package, list-checks counts the files of each File class, and a second package has its own numbers", async (t) => {
  const dir = projectWith(t, {
    "package.json": '{"name":"root","private":true}',
    "README.md": "# demo\n",
    "src/a.js": "export const a = 1;\n",
    "src/b.js": "export const b = 1;\n",
    "test/a.test.js": "// test\n",
    "test/fixtures/data.json": "{}\n",
    "dist/out.js": "x\n",
    "docs/guide.md": "# guide\n",
    "packages/lib/package.json": '{"name":"lib"}',
    "packages/lib/index.js": "module.exports = 1;\n",
    "packages/lib/test/lib.test.js": "// test\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const counts = (path: string): Record<string, number> => {
    const c = l.contexts.find((x) => x.kind === "package" && x.path === path);
    assert.ok(c, path);
    return Object.fromEntries(c.file_classes.map((f) => [f.class, f.files]));
  };
  assert.deepEqual(counts("."), {
    source: 3,
    test_code: 1,
    test_data: 1,
    build_output: 1,
    documentation: 2,
  });
  assert.deepEqual(counts("packages/lib"), {
    source: 2,
    test_code: 1,
    test_data: 0,
    build_output: 0,
    documentation: 0,
  });
  // The classes come in a fixed order.
  assert.deepEqual(
    l.contexts[1]?.file_classes.map((f) => f.class),
    ["source", "test_code", "test_data", "build_output", "documentation"],
  );
  const md = (await markdownOf(t, dir)).join("\n");
  assert.ok(md.includes("File classes:"), md);
});

test("per package, list-checks names the Services that its env files and Test code refer to, with the file and line", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "docker-compose.yml":
      "services:\n  api:\n    build: .\n  cache:\n    image: redis:7\n",
    ".env.test": "A=1\nAPI_URL=http://api:3000/\n",
    "packages/other/package.json": '{"name":"other"}',
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const root = l.contexts.find((c) => c.kind === "package" && c.path === ".");
  const other = l.contexts.find(
    (c) => c.kind === "package" && c.path === "packages/other",
  );
  assert.deepEqual(root?.service_refs, [
    { service: "api", file: ".env.test", line: 2 },
  ]);
  assert.deepEqual(other?.service_refs, []);
  const md = (await markdownOf(t, dir)).join("\n");
  assert.ok(md.includes("`api`") && md.includes(".env.test"), md);
});

test("a Service whose image uses a variable that nothing answers is not started, and the reason names the variable", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "docker-compose.yml":
      "services:\n  db:\n    image: postgres:${PG_VERSION}\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const db = l.services.find((s) => s.name === "db");
  assert.equal(db?.started, false);
  assert.equal(db.blocked, false);
  assert.ok(db.reason.includes("PG_VERSION"), db.reason);
});

test("the Run blocks the Suite with the reason and the code that list-checks shows", async (t) => {
  const dir = projectWith(t, {
    "package.json": mochaPackage,
    "docker-compose.yml": unresolvedCompose,
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const listed = l.contexts.find((c) => c.kind === "package")?.tests?.suites[0]
    ?.blocked;
  assert.ok(listed);

  const run = await standInRun(t, ["test", dir, "--only", "tests.existing"]);

  const ran = run.report.checks.find((c) => c.check_id === "tests.existing");
  assert.equal(ran?.status, "blocked", run.stderr);
  assert.equal(ran.reason_code, listed.reason_code);
  assert.equal(reasonOf(run, "tests.existing"), listed.reason);
});
