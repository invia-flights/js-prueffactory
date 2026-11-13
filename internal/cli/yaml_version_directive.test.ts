// Seam A with the stand-in docker (spec 18, ticket 05; P3): artifacts.structured
// reads a YAML file that starts with the directive of the current YAML version,
// and a parse error on the first line of a file has line 1. go-yaml refused
// %YAML 1.2 and named no line for an error on the first line; the Gate of a
// valid file and a Finding without a location were both wrong for the user.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const testTimeout = 60_000;

/** structured runs artifacts.structured on a project with one YAML file. */
async function structured(t: TestContext, yaml: string) {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": '{"name":"x","version":"1.0.0","private":true}\n',
    "config/app.yaml": yaml,
  });
  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    "artifacts.structured",
  ]);
  return {
    r,
    findings: r.report.findings.filter(
      (f) => f.check_id === "artifacts.structured",
    ),
  };
}

for (const version of ["1.1", "1.2"]) {
  test(
    `a YAML file that starts with %YAML ${version} has no Finding`,
    { timeout: testTimeout },
    async (t) => {
      const { r, findings } = await structured(
        t,
        `%YAML ${version}\n---\na: 1\n`,
      );
      assert.deepEqual(findings, []);
      assert.equal(r.report.run.exit_code, 0, r.stderr);
    },
  );
}

for (const version of ["1.3", "2.0"]) {
  test(
    `a YAML file that starts with %YAML ${version} is still a Gate, and the error is on line 1`,
    { timeout: testTimeout },
    async (t) => {
      const { r, findings } = await structured(
        t,
        `%YAML ${version}\n---\na: 1\n`,
      );
      assert.deepEqual(
        findings.map((f) => [
          f.rule_id,
          f.gate,
          f.locations[0]?.path,
          f.locations[0]?.start?.line,
        ]),
        [["invalid-yaml", true, "config/app.yaml", 1]],
      );
      assert.equal(r.report.run.exit_code, 1);
    },
  );
}

test(
  "a YAML file whose error is on its first line has line 1 in its Finding",
  { timeout: testTimeout },
  async (t) => {
    const { findings } = await structured(t, "key: value: x\n");
    assert.deepEqual(
      findings.map((f) => [
        f.rule_id,
        f.locations[0]?.path,
        f.locations[0]?.start?.line,
      ]),
      [["invalid-yaml", "config/app.yaml", 1]],
    );
  },
);

test(
  "a YAML file whose error is on a later line keeps that line",
  { timeout: testTimeout },
  async (t) => {
    const { findings } = await structured(t, "a: 1\nb: 2\nc: d: e\n");
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.locations[0]?.start?.line, 3);
  },
);
