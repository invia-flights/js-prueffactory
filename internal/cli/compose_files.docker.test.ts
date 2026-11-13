// Seam A with a real Docker daemon (spec 19, ticket 03, finding G7): a compose
// file that only adds starts the Service the base pair lacks, and changes none
// that the base pair defines. Not run on the machines that wrote it: no Docker
// daemon was available there.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import {
  executionsOf,
  full,
  limitationOf,
  serviceNamed,
} from "./suites.testutil.ts";

const existing = "tests.existing";

test("a docker-compose.test.yml next to the base file starts the Service that only it defines", async (t) => {
  const original = copyProject(t, "compose-extra-file");

  const r = await realRun(t, ["test", original, "--only", existing]);

  assert.equal(r.code, 0, r.stderr);
  const s = full(r);
  const [suite] = executionsOf(s, existing);
  assert.equal(suite?.status, "completed");
  assert.equal(suite.outcome, "passed");
  assert.equal(s.summary.test_cases.passed, 2);

  const redis = serviceNamed(s, "redis");
  assert.equal(redis.status, "started");
  assert.equal(redis.compose_file, "docker-compose.test.yml");
  assert.deepEqual(redis.other_compose_files, []);

  // The image the second file gives to web changes nothing: the base file
  // defines web with a build section, so the Run does not start it.
  const web = serviceNamed(s, "web");
  assert.equal(web.status, "not_started");
  assert.equal(web.compose_file, "docker-compose.yml");
  assert.deepEqual(web.other_compose_files, ["docker-compose.test.yml"]);
  assert.equal(limitationOf(s, "compose_files_not_used"), undefined);
  assertNothingLeft(r);
});
