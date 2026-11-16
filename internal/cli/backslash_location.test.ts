// Seam A without Docker: a project file with a backslash in its name that gets
// a Finding (spec 22, ticket 04 review). The location rule of the Report
// forbids a backslash, so the Report writes it as %5C and the Run ends as it
// would without the backslash.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

test("a Finding in a file whose name has a backslash is located with %5C and the Report stays valid", async (t) => {
  const dir = copyProject(t, "clean-mocha");
  mkdirSync(join(dir, "pkg\\x"));
  writeFileSync(join(dir, "pkg\\x", "package.json"), "{ not json");

  const r = await standInRun(t, ["test", dir, "--only", "package.manifest"]);

  assert.notEqual(r.code, 3, r.stderr);
  assert.equal(r.report.findings.length > 0, true, r.stderr);
  const paths = r.report.findings.flatMap((f) =>
    f.locations.map((l) => l.path),
  );
  assert.ok(paths.includes("pkg%5Cx/package.json"), paths.join("\n"));
  assert.ok(
    paths.every((p) => !p.includes("\\")),
    paths.join("\n"),
  );
  assert.deepEqual(check(r.reportDir), []);
});
