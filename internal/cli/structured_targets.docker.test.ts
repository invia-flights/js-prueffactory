// Which JSON and YAML files api.lint and schema.compile examine, end to end
// with a real Docker daemon (spec 19, ticket 17, findings P14 and P9). The
// project `structured-file-targets` holds a config file with a map at
// `swagger`, a plain OpenAPI description and a plain schema; the files with a
// byte order mark are written into the test's own copy.
//
// The two suspected consequences were run by hand against Redocly CLI 2.70.0
// at the start of the ticket: it reads a description that begins with a byte
// order mark, in YAML and in JSON, without a word, so no `redocly-parse-error`
// warning applies; and for the config file it prints "Something went wrong
// ... Unsupported OpenAPI version: [object Object]" and no report, which the
// Check would have ended as `tool_output_unreadable`.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { executionIn, findingsIn, parseReport } from "./parse.testutil.ts";
import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";

const bom = "\uFEFF";

test("api.lint examines a description that begins with a byte order mark and leaves a config file with a map at swagger alone", async (t) => {
  const original = copyProject(t, "structured-file-targets");
  // The description has no `info.version`: the error proves Redocly read it.
  writeFileSync(
    join(original, "api", "bom.yaml"),
    `${bom}openapi: 3.0.3\ninfo:\n  title: Bom\npaths:\n  /x:\n    get:\n      operationId: getX\n      responses:\n        "200":\n          description: ok\n`,
  );

  const r = await realRun(t, ["test", original, "--only", "api.lint"]);

  assert.equal(r.code, 0, r.stderr);
  const s = parseReport(r);
  const e = executionIn(s, "api.lint");
  // Not tool_output_unreadable: Redocly never sees config/default.yaml.
  assert.deepEqual([e.status, e.gate], ["completed", 0], e.reason ?? "");
  const found = findingsIn(s, "api.lint");
  assert.deepEqual(
    found.map((f) => f.locations[0]?.path).sort(),
    ["api/bom.yaml", "api/plain.yaml"],
    JSON.stringify(found.map((f) => [f.rule_id, f.message])),
  );
  for (const f of found) {
    assert.equal(f.gate, false);
    assert.equal(f.locations[0]?.start?.line, 2, f.locations[0]?.path);
  }
  assertNothingLeft(r);
});

test("schema.compile compiles a schema file that begins with a byte order mark", async (t) => {
  const original = copyProject(t, "structured-file-targets");
  writeFileSync(
    join(original, "schemas", "bom-broken.schema.json"),
    `${bom}{"$schema":"http://json-schema.org/draft-07/schema#","type":"strng"}\n`,
  );
  writeFileSync(
    join(original, "schemas", "bom.schema.json"),
    `${bom}{"$schema":"http://json-schema.org/draft-07/schema#","type":"object"}\n`,
  );

  const r = await realRun(t, ["test", original, "--only", "schema.compile"]);

  assert.equal(r.code, 0, r.stderr);
  const s = parseReport(r);
  const e = executionIn(s, "schema.compile");
  assert.deepEqual([e.status, e.gate], ["completed", 0], e.reason ?? "");
  // The broken one is named, so the file was read; the valid ones are not.
  const found = findingsIn(s, "schema.compile");
  assert.deepEqual(
    found.map((f) => [f.locations[0]?.path, f.rule_id]),
    [["schemas/bom-broken.schema.json", "invalid-schema"]],
  );
  assertNothingLeft(r);
});
