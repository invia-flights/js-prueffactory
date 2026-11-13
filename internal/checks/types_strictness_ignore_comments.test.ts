// How types.strictness starts type-coverage (spec 20, ticket 05): through the
// helper that switches off the tool's ignore comments, with the stand-in
// container. What the helper does to a real type-coverage is shown by
// type_coverage_run.toolset.test.ts, and the Type coverage of two real
// packages by cli/types_strictness.docker.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ContainerSpec } from "../docker/driver.ts";
import { runInPackage } from "./unreadable_output.testutil.ts";

const pkg = {
  "package.json": '{"name":"x","version":"1.0.0"}',
  "index.js": "module.exports = 1;\n",
};

const coverageGood =
  '{"succeeded":true,"correctCount":17,"percent":89.47,"percentString":"89.47","totalCount":19}';

function isCoverage(spec: ContainerSpec): boolean {
  return (spec.name ?? "").startsWith("coverage");
}

test("types.strictness starts type-coverage through the helper that switches off its ignore comments, with the tool's own options", async (t) => {
  const started: ContainerSpec[] = [];
  const res = await runInPackage(t, "types.strictness", pkg, (spec) => {
    if (isCoverage(spec)) {
      started.push(spec);
      return { stdout: coverageGood };
    }
    return {};
  });

  assert.equal(res.status, "completed", res.reason ?? "");
  assert.ok(started.length > 0, "type-coverage did not run");
  for (const spec of started) {
    const [node, helper, list, tool, ...options] = spec.cmd ?? [];
    assert.equal(node, "node");
    assert.equal(helper, "/jspf/type-coverage-run.js");
    assert.equal(list, "/jspf/typecoverage-files.json");
    assert.ok(tool?.endsWith("/type-coverage/bin/type-coverage"), tool);
    assert.deepEqual(options.slice(0, 1), ["-p"]);
    assert.ok(options.includes("--strict"), options.join(" "));
    assert.ok(options.includes("--ignore-catch"), options.join(" "));
    assert.ok(options.includes("--json-output"), options.join(" "));
    const files = new Map(
      (spec.files ?? []).map((f) => [
        f.path,
        Buffer.from(f.content).toString("utf8"),
      ]),
    );
    assert.match(
      files.get("/jspf/type-coverage-run.js") ?? "",
      /collectIgnoreLines/,
      "the helper is not in the container",
    );
    assert.ok(
      files.has("/jspf/file-list-tool.js"),
      "the helper hands over to file-list-tool.js, which must be there too",
    );
  }
});

test("types.strictness: a helper that cannot switch the comments off is a tool failure and no Type coverage", async (t) => {
  const res = await runInPackage(t, "types.strictness", pkg, (spec) =>
    isCoverage(spec)
      ? {
          exitCode: 2,
          stderr:
            "type-coverage-run: cannot switch off the ignore comments of type-coverage (x)",
        }
      : {},
  );

  assert.equal(res.status, "tool_error");
  assert.equal(res.reasonCode, "type_coverage_failed");
  assert.match(res.reason ?? "", /cannot switch off the ignore comments/);
  assert.deepEqual(res.metrics ?? [], []);
});
