import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { call, tempDir } from "./cli.testutil.ts";
import { projectWith } from "./listchecks.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

// Seam A: a compose file that repeats one key thousands of times is a file
// that is not valid, not the end of the process (spec 15, N1).

const repeatedKey = "image: postgres:17-alpine\n".repeat(8000);

test("list-checks on a project whose compose file repeats a key 8,000 times exits 0 and lists no service of it", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "docker-compose.yml": repeatedKey,
  });

  const start = performance.now();
  const r = await call(noDocker(t), "list-checks", dir, "--format", "json");
  const ms = performance.now() - start;

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    (JSON.parse(r.stdout) as { services: unknown[] }).services,
    [],
  );
  assert.ok(ms < 10_000, `${ms.toFixed(0)} ms`);
});

test("a Run on that project reports the compose file as not valid YAML in one short Limitation", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": '{"name":"x","version":"1.0.0","private":true}\n',
    "docker-compose.yml": repeatedKey,
  });

  const r = await standInRun(t, ["test", dir, "--only", "package.manifest"]);

  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as {
    limitations: { reason_code: string; path: string; message: string }[];
  };
  const limit = raw.limitations.find(
    (l) => l.reason_code === "compose_file_unreadable",
  );
  assert.ok(limit, r.stderr);
  assert.equal(limit.path, "docker-compose.yml");
  assert.equal(
    limit.message,
    'The compose file docker-compose.yml was not read: it is not valid YAML of the compose format: `line 2: mapping key "image" already defined at line 1`; `line 3: mapping key "image" already defined at line 1`; `line 4: mapping key "image" already defined at line 1`; and 8 more. Services it declares are missing from this Run.',
  );
});
