// Seam A without Docker: a compose file whose values nest very deep, or whose
// `${` text is hostile, does not end or stall Discovery. list-checks exits 0
// and says what it could not read.
import assert from "node:assert/strict";
import { test } from "node:test";

import { call } from "./cli.testutil.ts";
import {
  listChecksJSON,
  noDockerEnv,
  projectWith,
} from "./listchecks.testutil.ts";

const nestedBrackets = "[".repeat(4000) + "]".repeat(4000);

/** nestedDefaults is `${A:-${A:-...redis:7...}}` with the given number of levels. */
function nestedDefaults(levels: number): string {
  return "${A:-".repeat(levels) + "redis:7" + "}".repeat(levels);
}

async function serviceOfImage(
  t: import("node:test").TestContext,
  image: string,
) {
  const dir = projectWith(t, {
    "docker-compose.yml": `services:\n  cache:\n    image: ${image}\n`,
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const s = l.services.find((x) => x.name === "cache");
  assert.ok(s, "the service is not listed");
  return s;
}

test("list-checks exits 0 for an environment value nested 4,000 levels", async (t) => {
  const dir = projectWith(t, {
    "docker-compose.yml": `services:
  db:
    image: postgres:17
    environment:
      A: ${nestedBrackets}
`,
  });

  const r = await call(noDockerEnv(t), "list-checks", dir, "--format", "json");

  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
});

test("list-checks exits 0 for a map key nested 4,000 levels", async (t) => {
  const dir = projectWith(t, {
    "docker-compose.yml": `services:
  db:
    image: postgres:17
    environment:
      ? ${nestedBrackets}
      : x
`,
  });

  const r = await call(noDockerEnv(t), "list-checks", dir, "--format", "json");

  assert.equal(r.code, 0, r.stderr);
});

test("an image of 32 nested ${...} levels resolves as before", async (t) => {
  const s = await serviceOfImage(t, nestedDefaults(32));

  assert.equal(s.family, "redis");
  assert.equal(s.started, true);
});

test("an image of 33 nested ${...} levels is a value the tool could not resolve", async (t) => {
  const s = await serviceOfImage(t, nestedDefaults(33));

  assert.equal(s.started, false);
  assert.ok(s.reason.includes("nested deeper than 32 levels"), s.reason);
});

test("an image of 20,000 nested ${...} levels ends Discovery with exit 0", async (t) => {
  const s = await serviceOfImage(t, nestedDefaults(20_000));

  assert.equal(s.started, false);
  assert.ok(s.reason.includes("nested deeper than 32 levels"), s.reason);
  assert.ok(s.reason.length < 300, "the reason must not repeat the value");
});

test("a 160 KB image value full of `${` is scanned in well under the 15 seconds it took", async (t) => {
  const image = "${".repeat(80_000);
  const began = performance.now();

  const s = await serviceOfImage(t, image);

  const ms = performance.now() - began;
  assert.equal(s.started, false);
  assert.ok(ms < 3000, `the scan took ${String(Math.round(ms))} ms`);
});
