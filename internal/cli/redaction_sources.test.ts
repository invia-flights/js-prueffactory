import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { killed } from "./tool_failures.testutil.ts";

// Seam A with the stand-in docker, on the project redaction-sources (spec 21,
// finding S4): every credential of its .npmrc is a value the Redactor knows
// before the Suite's output is written, so a tool that prints one leaves it in
// no file of the report folder. Every planted value is invented.

// What the project's .npmrc plants, in the forms a tool might print.
const planted = [
  "sk_prod_4f9a7c21", // the password of registry=https://ci:...@npm.example.test/
  "sk_prod_61be0d52", // the password of a scoped registry
  "sk_prod_b7e30a94", // the user of a proxy URL that has no password
  "sk_prod_77aa31ce", // a token followed by "; ci token"
  "sk_prod_c9d4e205", // the password inside a base64 _auth
  "Y2ktYm90OnNrX3Byb2RfYzlkNGUyMDU=", // the base64 _auth as written
  "ci-bot:sk_prod_c9d4e205", // and decoded
];

// The reference is no value: it stays readable.
const reference = "${NPM_PASSWORD}";

// assertValuesInNoReportFile walks every file of the report folder.
function assertValuesInNoReportFile(dir: string, values: string[]): number {
  let files = 0;
  const walk = (p: string): void => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, e.name);
      if (e.isDirectory()) {
        walk(q);
        continue;
      }
      files++;
      const data = readFileSync(q, "latin1");
      for (const v of values) {
        assert.ok(
          !data.includes(v),
          `${relative(dir, q)} holds ${v.slice(0, 12)}...`,
        );
      }
    }
  };
  walk(dir);
  return files;
}

test("a credential of the project's .npmrc that a tool prints is in no file of the report folder", async (t) => {
  const original = copyProject(t, "redaction-sources");
  const output =
    planted
      .map((v, i) => `npm http fetch GET 401 ${v} attempt ${String(i)}`)
      .join("\n") + `\nnpm warn config ${reference} is not set\n`;

  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    {
      containers: [
        {
          match: { name: "tests-c-0002" },
          ...killed,
          stdout: output,
          stderr: output,
        },
      ],
    },
  );

  assert.ok(r.reportDir, r.stderr);
  const files = assertValuesInNoReportFile(r.reportDir, planted);
  assert.ok(files >= 2, `only ${String(files)} file(s) in the report folder`);

  // The tool's text is there, with the values replaced and the reference intact.
  const logs = readdirSync(r.reportDir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith("test-output.log"))
    .map((f) => readFileSync(join(r.reportDir, f), "utf8"));
  assert.ok(logs.length > 0, "the Suite's output is not in the report folder");
  for (const log of logs) {
    assert.match(log, /npm http fetch GET 401 \[REDACTED\] attempt 0/);
    assert.ok(log.includes(reference), "the placeholder was redacted");
  }
  r.docker.assertNothingLeft();
});
