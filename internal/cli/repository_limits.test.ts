import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: the limits that cut what a repository or
// schema Check reads. Each limit is a Limitation of the Report with the
// reason code and the file it is about, and the Check is partial where a
// part of the project was not examined.

const packageJSON = '{"name":"limits","version":"1.0.0","private":true}\n';

function project(t: TestContext, files: Record<string, string>): string {
  const dir = tempDir(t);
  writeFiles(dir, { "package.json": packageJSON, ...files });
  return dir;
}

function checkOf(
  r: StandInRun,
  id: string,
): StandInRun["report"]["checks"][number] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

test("a .gitlab-ci.yml whose local includes reach GitLab's limit stops following includes and says which file held the include", async (t) => {
  // GitLab reads at most 150 files in one pipeline. The glob matches 160
  // files, so the Check reads the main file and 149 of them.
  const files: Record<string, string> = {
    ".gitlab-ci.yml": 'include:\n  - local: "ci/*.yml"\n',
  };
  for (let i = 0; i < 160; i++) {
    const n = String(i).padStart(3, "0");
    files[`ci/job-${n}.yml`] = `job-${n}:\n  script:\n    - echo ${n}\n`;
  }

  const r = await standInRun(
    t,
    ["test", project(t, files), "--only", "repository.gitlab-ci"],
    {},
  );

  assert.equal(r.code, 0, r.stderr);
  const over = r.report.limitations.filter(
    (l) => l.reason_code === "includes_over_limit",
  );
  assert.equal(over.length, 1, JSON.stringify(r.report.limitations));
  assert.equal(over[0]?.path, ".gitlab-ci.yml");
  const c = checkOf(r, "repository.gitlab-ci");
  assert.equal(c.status, "completed");
  assert.equal(c.gate, 0);
});

test("a project with more JSON Schema files than one Run examines gets a partial schema.compile and one Limitation per file left out", async (t) => {
  // One container gets at most 1000 schema files; three more are left out,
  // the last ones in path order.
  const files: Record<string, string> = {};
  const answers: unknown[] = [];
  for (let i = 0; i < 1003; i++) {
    const path = `schemas/s${String(i).padStart(4, "0")}.json`;
    files[path] = '{"$schema":"http://json-schema.org/draft-07/schema#"}\n';
    if (i < 1000) {
      answers.push({
        path,
        draft: "draft-07",
        lax: null,
        strict: null,
        remote: [],
      });
    }
  }

  const r = await standInRun(
    t,
    ["test", project(t, files), "--only", "schema.compile"],
    {
      containers: [
        {
          match: { cmd: "/jspf/schema-compile.js" },
          stdout: JSON.stringify({ version: "8.17.1", schemas: answers }),
        },
      ],
    },
  );

  const c = checkOf(r, "schema.compile");
  assert.equal(c.status, "partial", r.stderr);
  assert.equal(c.reason_code, "schema_files_not_examined");
  const left = r.report.limitations.filter(
    (l) => l.reason_code === "schema_files_not_examined",
  );
  assert.deepEqual(
    left.map((l) => l.path),
    ["schemas/s1000.json", "schemas/s1001.json", "schemas/s1002.json"],
  );
  assert.match(
    reasonOf(r, "schema.compile"),
    /^3 JSON Schema file\(s\) were left out/,
  );
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === "schema.compile"),
    [],
  );
});
