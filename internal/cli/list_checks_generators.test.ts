// Seam A without Docker: which scripts schema.drift runs, and that
// list-checks shows them (spec 19, ticket 20, finding P11). A generator
// script has a written definition (README, "Generator scripts") that errs on
// the safe side: a script that serves, validates, migrates or publishes is
// never run.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { call } from "./cli.testutil.ts";
import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
  type ListJSON,
} from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

/** listed runs list-checks on a package with the given scripts. */
async function listed(
  t: TestContext,
  scripts: Record<string, string>,
): Promise<ListJSON> {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({ name: "demo", scripts }),
  });
  return listChecksJSON(t, dir, "--format", "json");
}

function generatorsOf(l: ListJSON, path = "."): string[] {
  const c = l.contexts.find((x) => x.kind === "package" && x.path === path);
  assert.ok(c, `no package Context ${path}`);
  return c.generator_scripts.map((g) => g.name);
}

test("a swagger UI server script is no generator: schema.drift does not apply", async (t) => {
  const l = await listed(t, {
    test: "node --test",
    swagger: "node scripts/swagger-ui-server.js",
  });
  const [got, reason] = applicabilityAt(l, "schema.drift", "package");
  assert.equal(got, "not_applicable");
  assert.ok(reason.includes("no_generator_script"), reason);
  assert.deepEqual(generatorsOf(l), []);
});

describe("scripts that are not generator scripts", () => {
  const cases: [string, string][] = [
    ["openapi:serve", "node tools/openapi.js"],
    ["validate:schema", "node tools/schema.js"],
    ["db:schema:migrate", "node tools/schema.js"],
    ["schema:drop", "node tools/schema.js --force"],
    ["generate-release", "node tools/release.js --publish"],
    ["gen:api", "node tools/api.js && node tools/other.js"],
    ["gen:api", "node tools/api.js | tee api.json"],
    ["gen:api", "node tools/api.js > api.json"],
    ["gen:api", "node ../outside/api.js"],
    ["gen:api", "node /opt/api.js"],
    ["generate", "node tools/api.js --watch"],
    ["generate", "node tools/api.js --serve"],
    ["swagger2schema", "node tools/api.js"],
    ["schema", "node tools/api.js"],
    ["generate:test-data", "node tools/data.js"],
    ["gen:seed", "node tools/seed.js"],
    ["codegen:deploy", "node tools/api.js"],
    ["generate:start", "node tools/api.js"],
    ["schema:dev:build", "node tools/api.js"],
    ["openapi:lint:write", "node tools/api.js"],
    ["generate:upload", "node tools/api.js"],
    ["generate:push", "node tools/api.js"],
    ["generate:verify", "node tools/api.js"],
    ["generate:check", "node tools/api.js"],
    ["generate:migration", "node tools/api.js"],
    ["generate:ui", "node tools/api.js"],
    ["generate:server", "node tools/api.js"],
    ["generate:watch", "node tools/api.js"],
    ["generate:release", "node tools/api.js"],
    ["generate:deploy", "node tools/api.js"],
    ["genesis", "node tools/api.js"],
    ["build:schemas", "node tools/api.js"],
    ["prebuild", "node tools/api.js"],
  ];
  for (const [name, script] of cases) {
    test(`${name} = ${script}`, async (t) => {
      const l = await listed(t, { [name]: script });
      const [got, reason] = applicabilityAt(l, "schema.drift", "package");
      assert.equal(got, "not_applicable");
      assert.ok(reason.includes("no_generator_script"), reason);
      assert.deepEqual(generatorsOf(l), []);
    });
  }
});

describe("scripts that are generator scripts", () => {
  const names = [
    "generate",
    "gen:api",
    "codegen",
    "build:openapi",
    "schema:export",
    "update-swagger",
    "openapi.write",
    "swagger_dump",
    "schema-sync",
    "Gen:Types",
    "generate-docs",
    "codegen:api",
  ];
  for (const name of names) {
    test(name, async (t) => {
      const l = await listed(t, { [name]: "node tools/api.js" });
      assert.equal(
        applicabilityAt(l, "schema.drift", "package")[0],
        "applicable",
      );
      assert.deepEqual(generatorsOf(l), [name]);
    });
  }

  test("an environment assignment before node and arguments stay accepted", async (t) => {
    const l = await listed(t, {
      "gen:api": "API_HOST=localhost node ./tools/api.js --out schemas",
    });
    assert.deepEqual(generatorsOf(l), ["gen:api"]);
  });
});

describe("list-checks shows the generator scripts of each package", () => {
  const files = {
    "package.json": JSON.stringify({
      name: "root",
      scripts: {
        "gen:schema": "FOO=1 node scripts/gen.js --out schemas",
        swagger: "node scripts/swagger-ui-server.js",
      },
    }),
    "scripts/gen.js": "",
    "sub/package.json": JSON.stringify({
      name: "sub",
      scripts: { test: "node --test", generate: "node gen.mjs" },
    }),
    "plain/package.json": JSON.stringify({
      name: "plain",
      scripts: { test: "node --test" },
    }),
  };

  test("in the JSON form", async (t) => {
    const l = await listChecksJSON(
      t,
      projectWith(t, files),
      "--format",
      "json",
    );
    const root = l.contexts.find((c) => c.kind === "package" && c.path === ".");
    assert.deepEqual(root?.generator_scripts, [
      {
        name: "gen:schema",
        file: "scripts/gen.js",
        args: ["--out", "schemas"],
        env: ["FOO"],
      },
    ]);
    assert.deepEqual(generatorsOf(l, "sub"), ["generate"]);
    assert.deepEqual(generatorsOf(l, "plain"), []);
    const project = l.contexts.find((c) => c.kind === "project");
    assert.deepEqual(project?.generator_scripts, []);
  });

  test("in the text form", async (t) => {
    const r = await call(noDocker(t), "list-checks", projectWith(t, files));
    assert.equal(r.code, 0, r.stderr);
    const at = r.stdout.indexOf("Generator scripts (schema.drift runs these):");
    assert.ok(at >= 0, r.stdout);
    const section = r.stdout.slice(at);
    assert.ok(
      section.includes(
        "| `.` | `gen:schema` | `FOO=… node scripts/gen.js --out schemas` |",
      ),
      section,
    );
    assert.ok(
      section.includes("| `sub` | `generate` | `node gen.mjs` |"),
      section,
    );
    assert.ok(!section.includes("swagger"), section);
    assert.ok(!section.includes("plain"), section);
  });

  test("a project without any shows no section", async (t) => {
    const r = await call(
      noDocker(t),
      "list-checks",
      projectWith(t, { "package.json": '{"name":"demo"}' }),
    );
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!r.stdout.includes("Generator scripts ("), r.stdout);
  });
});

describe("hostile manifests", () => {
  test("a manifest with 10,000 scripts is read in linear time and lists them", async (t) => {
    const scripts: Record<string, string> = {};
    for (let i = 0; i < 10_000; i++) {
      scripts[`gen:s${String(i)}`] = `node tools/g${String(i)}.js`;
      scripts[`serve:s${String(i)}`] = `node tools/s${String(i)}.js`;
    }
    const started = Date.now();
    const l = await listed(t, scripts);
    assert.equal(generatorsOf(l).length, 10_000);
    // About a second when quiet; a quadratic reader needs minutes.
    assert.ok(Date.now() - started < 60_000, "too slow");
  });

  test("a script name of 1 MiB is read in linear time and shown as a placeholder", async (t) => {
    const name = "gen:" + "a".repeat(1 << 20);
    const dir = projectWith(t, {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { [name]: "node tools/g.js", "gen:ok": "node tools/ok.js" },
      }),
    });
    const started = Date.now();
    const l = await listChecksJSON(t, dir, "--format", "json");
    assert.ok(Date.now() - started < 60_000, "too slow");
    const shown = generatorsOf(l);
    assert.equal(shown.length, 2);
    assert.ok(shown.includes("gen:ok"));
    assert.ok(
      shown.includes("(script name with unusual characters)"),
      shown[0],
    );
    for (const n of shown) assert.ok(n.length < 100, String(n.length));
  });

  test("a script name with markdown and control characters never reaches the text form raw", async (t) => {
    const name = "gen:`x`](http://evil.example)\n| a | b |";
    const dir = projectWith(t, {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { [name]: "node tools/g.js" },
      }),
    });
    mkdirSync(join(dir, "tools"), { recursive: true });
    writeFileSync(join(dir, "tools", "g.js"), "");
    const r = await call(noDocker(t), "list-checks", dir);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!r.stdout.includes("evil.example"), r.stdout);
  });
});
