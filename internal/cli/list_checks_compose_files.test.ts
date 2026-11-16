// Seam A without Docker: which compose files list-checks reads, and which file
// decides for a Service (spec 19, finding G7). The base file is the first that
// exists of compose.yaml, compose.yml, docker-compose.yaml and
// docker-compose.yml; its override file is layered over it; every other
// compose.<name>.<ext> only adds Services; a file that only starts with
// "compose" is no compose file.
import assert from "node:assert/strict";
import { test } from "node:test";

import { call } from "./cli.testutil.ts";
import {
  listChecksJSON,
  type ListJSON,
  projectWith,
} from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const composeFilesNotUsed = "compose_files_not_used";

function service(l: ListJSON, name: string): ListJSON["services"][number] {
  const s = l.services.find((x) => x.name === name);
  assert.ok(s, `${name} is not listed`);
  return s;
}

/** notUsed is the Limitations of Discovery that name a compose file that contributed nothing. */
function notUsed(l: ListJSON): { reason_code: string; message: string }[] {
  return l.contexts
    .flatMap((c) => c.limitations)
    .filter((x) => x.reason_code === composeFilesNotUsed);
}

test("a stale docker-compose.yml does not decide against compose.yaml, and is named as not used", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "docker-compose.yml": "services:\n  db:\n    image: postgres:13\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const db = service(l, "db");
  assert.equal(db.file, "compose.yaml");
  assert.deepEqual(db.also_defined_in, ["docker-compose.yml"]);
  assert.equal(db.declared_image, "postgres:16");
  const limits = notUsed(l);
  assert.equal(limits.length, 1, JSON.stringify(limits));
  assert.ok(
    limits[0]?.message.includes("docker-compose.yml"),
    limits[0]?.message,
  );
});

test("the stale file is named in the text of list-checks too", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "docker-compose.yml": "services:\n  db:\n    image: postgres:13\n",
  });

  const r = await call(noDocker(t), "list-checks", dir);

  assert.equal(r.code, 0, r.stderr);
  const row = r.stdout.split("\n").find((x) => x.startsWith("| `db` |")) ?? "";
  assert.ok(row.includes("`compose.yaml`"), row);
  assert.ok(row.includes("docker-compose.yml"), row);
  assert.ok(r.stdout.includes(composeFilesNotUsed), r.stdout);
});

test("compose.override.yaml changes the image of a service of compose.yaml, as docker compose does", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.override.yaml": "services:\n  db:\n    image: redis:7\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const db = service(l, "db");
  assert.equal(db.family, "redis");
  assert.equal(db.declared_image, "redis:7");
  assert.equal(db.file, "compose.override.yaml");
  assert.deepEqual(db.also_defined_in, ["compose.yaml"]);
  assert.deepEqual(notUsed(l), []);
});

test("docker-compose.ci.yml adds the service the base pair lacks and changes none that it has", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "docker-compose.ci.yml":
      "services:\n  cache:\n    image: redis:7\n  db:\n    image: postgres:13\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const cache = service(l, "cache");
  assert.equal(cache.file, "docker-compose.ci.yml");
  assert.deepEqual(cache.also_defined_in, []);
  assert.equal(cache.family, "redis");
  const db = service(l, "db");
  assert.equal(db.file, "compose.yaml");
  assert.equal(db.declared_image, "postgres:16");
  assert.deepEqual(db.also_defined_in, ["docker-compose.ci.yml"]);
  assert.deepEqual(notUsed(l), []);
});

test("an additive file that adds nothing is named as not used", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "compose.test.yml": "services:\n  db:\n    environment:\n      A: b\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  assert.equal(notUsed(l).length, 1);
  assert.ok(notUsed(l)[0]?.message.includes("compose.test.yml"));
});

test("composer.yaml and compose-notes.yml are no compose files: no Service, no problem, no Limitation", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "composer.yaml": "services:\n  leak:\n    image: redis:7\n",
    "compose-notes.yml": "services: [this is: not valid",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");
  const r = await call(noDocker(t), "list-checks", dir);

  assert.deepEqual(
    l.services.map((s) => s.name),
    ["db"],
  );
  assert.deepEqual(service(l, "db").also_defined_in, []);
  assert.deepEqual(notUsed(l), []);
  assert.ok(!r.stdout.includes("composer.yaml"), r.stdout);
  assert.ok(!r.stdout.includes("compose-notes.yml"), r.stdout);
  assert.ok(!r.stderr.includes("compose-notes.yml"), r.stderr);
});
