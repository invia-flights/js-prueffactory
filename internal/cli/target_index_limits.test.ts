// Seam A with the stand-in docker: a file over the read cap and a file over
// the depth limit are named in the Limitation of every Check that would have
// examined them, and the target index reads each of them once (spec 15, P10).
import assert from "node:assert/strict";
import { test } from "node:test";

import { countIndexWork, mostWork } from "../checks/target_index.testutil.ts";
import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const brackets = (n: number): string => "[".repeat(n) + "]".repeat(n);

// 16 MiB is the read cap; the padding makes the file one byte over it.
const overTheCap = (head: string): string =>
  head + "#" + "x".repeat((16 << 20) - head.length) + "\n";

const ajvAnswer = {
  match: { cmd: "/jspf/schema-compile.js" },
  stdout: JSON.stringify({
    version: "8.17.1",
    schemas: [
      {
        path: "schemas/user.schema.json",
        draft: "draft-07",
        lax: null,
        strict: null,
        remote: [],
      },
    ],
  }),
};

test("a file over the read cap is named by every Check that looks at YAML and JSON files, and read once", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": '{"name":"x","version":"1.0.0","private":true}\n',
    "schemas/user.schema.json":
      '{"$schema":"http://json-schema.org/draft-07/schema#"}',
    "api/openapi.yaml": "openapi: 3.0.3\npaths: {}\n",
    "k8s/deploy.yaml": "apiVersion: v1\nkind: ConfigMap\n",
    "data/huge.yaml": overTheCap("name: huge\n"),
  });
  const work = countIndexWork(t);

  const r = await standInRun(
    t,
    [
      "test",
      dir,
      "--only",
      "schema.compile,api.lint,repository.kubernetes,artifacts.structured",
    ],
    { containers: [ajvAnswer] },
  );

  const named = r.report.limitations
    .filter((l) => l.reason_code === "files_too_large_to_read")
    .map((l) => [l.check_id, l.message]);
  const message = "1 file(s) are over 16 MiB and were not read: data/huge.yaml";
  assert.deepEqual(
    named.sort(),
    [
      "api.lint",
      "artifacts.structured",
      "repository.kubernetes",
      "schema.compile",
    ].map((id) => [id, message]),
    r.stderr,
  );
  const huge = [...work.reads].filter(([p]) => p.endsWith("huge.yaml"));
  assert.deepEqual(
    huge.map(([, n]) => n),
    [1],
  );
  assert.equal(mostWork(work.reads), 1);
});

test("a file that nests too deep is named by schema.compile, api.lint and repository.kubernetes, and read once", async (t) => {
  const dir = tempDir(t);
  writeFiles(dir, {
    "package.json": '{"name":"x","version":"1.0.0","private":true}\n',
    "schemas/deep.json": `{"$schema":"http://json-schema.org/draft-07/schema#","x":${brackets(5000)}}`,
    "api/deep.yaml": `openapi: 3.0.3\nx: ${brackets(5000)}\n`,
    "k8s/deep.yaml": `apiVersion: v1\nkind: ConfigMap\nx: ${brackets(5000)}\n`,
  });
  const work = countIndexWork(t);

  const r = await standInRun(t, [
    "test",
    dir,
    "--only",
    "schema.compile,api.lint,repository.kubernetes,artifacts.structured",
  ]);

  const named = r.report.limitations
    .filter((l) => l.reason_code === "document_too_deep")
    .map((l) => [l.check_id, l.message]);
  assert.deepEqual(
    named.sort(),
    [
      [
        "api.lint",
        "1 files nest deeper than 1,000 levels and were not examined: api/deep.yaml",
      ],
      [
        "repository.kubernetes",
        "1 files nest deeper than 1,000 levels and were not examined: k8s/deep.yaml",
      ],
      [
        "schema.compile",
        "1 files nest deeper than 1,000 levels and were not examined: schemas/deep.json",
      ],
    ],
    r.stderr,
  );
  assert.equal(mostWork(work.reads), 1);
  assert.equal(mostWork(work.analyses), 1);
});
