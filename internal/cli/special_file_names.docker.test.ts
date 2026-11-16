// Files whose names a tool does not read literally, end to end with a real
// Docker daemon (spec 19, ticket 22, finding P17). Both cases were suspected
// in the audit, and the ticket's two first runs showed them: Redocly CLI
// expands the argument `api[v1].yaml` as a glob pattern, and Helm reads the
// value of `-f` as a CSV list, so a values file below a folder with a comma
// is a path it cannot open. The project `special-file-names` holds the files;
// the two names with `*` and `?`, which not every file system holds, are
// written into the test's own copy.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  executionIn,
  findingsIn,
  parseReport,
  type ParseFinding,
} from "./parse.testutil.ts";
import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";

function openapi(extra: { title?: string; version?: string }): string {
  const info = [
    ...(extra.title === undefined ? [] : [`  title: ${extra.title}`]),
    ...(extra.version === undefined ? [] : [`  version: "${extra.version}"`]),
  ];
  return `openapi: 3.0.3\ninfo:\n${info.join("\n")}\npaths:\n  /x:\n    get:\n      operationId: getX\n      responses:\n        "200":\n          description: ok\n`;
}

test("api.lint lints the file with a glob character in its name and not the files the pattern matches", async (t) => {
  const original = copyProject(t, "special-file-names");
  // Two files whose names differ only in a glob character, each with its own
  // error, and a pattern that matches the other one.
  writeFileSync(
    join(original, "api", "orders*.yaml"),
    openapi({ title: "Star" }),
  );
  writeFileSync(
    join(original, "api", "orders?.yaml"),
    openapi({ version: "1" }),
  );

  const r = await realRun(t, ["test", original, "--only", "api.lint"]);

  assert.equal(r.code, 0, r.stderr);
  const s = parseReport(r);
  const e = executionIn(s, "api.lint");
  assert.deepEqual([e.status, e.gate], ["completed", 0], e.reason ?? "");
  const errors = new Map<string, ParseFinding[]>();
  for (const f of findingsIn(s, "api.lint")) {
    const path = f.locations[0]?.path ?? "";
    errors.set(path, [...(errors.get(path) ?? []), f]);
    assert.equal(f.gate, false, "an error of api.lint is never a Gate");
  }
  // The committed file is the one linted: its missing `info.version` is at
  // line 2, the line of `info:`. apiv.yaml and api1.yaml are complete and
  // are not named.
  const named = (path: string, field: string) => {
    const found = errors.get(path) ?? [];
    assert.equal(found.length, 1, `${path}: ${JSON.stringify(found)}`);
    const [first] = found;
    assert.ok(first, path);
    assert.equal(first.rule_id, "struct");
    assert.equal(first.locations[0]?.start?.line, 2, path);
    assert.match(first.message, new RegExp("`" + field + "`"), path);
  };
  named("api/api[v1].yaml", "version");
  named("api/{a,b}.yaml", "title");
  named("api/orders*.yaml", "version");
  named("api/orders?.yaml", "title");
  assert.deepEqual([...errors.keys()].sort(), [
    "api/api[v1].yaml",
    "api/orders*.yaml",
    "api/orders?.yaml",
    "api/{a,b}.yaml",
  ]);
  assertNothingLeft(r);
});

test("repository.helm renders a values file below a folder with a comma, and one with a comma in its name", async (t) => {
  const original = copyProject(t, "special-file-names");

  const r = await realRun(t, ["test", original, "--only", "repository.helm"]);

  assert.equal(r.code, 0, r.stderr);
  const s = parseReport(r);
  const e = executionIn(s, "repository.helm");
  assert.deepEqual([e.status, e.gate], ["completed", 0], e.reason ?? "");
  // The one values file that does not render is the one that holds the
  // defect. Split at the comma, Helm could open neither file and the Report
  // would name both with "open charts/web: no such file or directory".
  const rendering = findingsIn(s, "repository.helm").filter(
    (f) => f.rule_id === "helm.template",
  );
  assert.deepEqual(
    rendering.map((f) => f.locations[0]?.path),
    ["charts/web,api/values-broken.yaml"],
    JSON.stringify(rendering.map((f) => f.message)),
  );
  assert.deepEqual(
    [rendering[0]?.gate, rendering[0]?.severity],
    [false, "error"],
  );
  assert.ok(
    rendering[0]?.evidence.some((x) => x.text.includes("service")),
    JSON.stringify(rendering[0]?.evidence),
  );
  for (const f of findingsIn(s, "repository.helm")) {
    assert.ok(
      !f.message.includes("no such file or directory"),
      `${f.title}: ${f.message}`,
    );
  }
  assertNothingLeft(r);
});
