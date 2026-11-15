// Seam A with the stand-in docker: the proxy variables that the docker CLI
// gets can carry credentials (`http://user:password@host`), and the CLI echoes
// them in an error message. The Run registers each value, and the userinfo of
// a URL value, with its Redactor before the first Check, so that the Report
// shows neither (spec 22, review of ticket 21; secrets-and-containment).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const password = "sk_prod_pxy9f3a7c1d5e8b2";
const proxy = `http://builder:${password}@proxy.example.invalid:3128`;

// textsOf is every file of the report folder and the progress lines.
function textsOf(dir: string, stderr: string): string {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"));
  return [stderr, ...files].join("\n");
}

for (const [variable, value] of [
  ["HTTPS_PROXY", proxy],
  ["http_proxy", proxy],
  ["ALL_PROXY", `socks5://builder:${password}@proxy.example.invalid:1080`],
  // No scheme: the userinfo stands before the host.
  ["HTTP_PROXY", `builder:${password}@proxy.example.invalid:3128`],
] as const) {
  test(`the password in ${variable} is not in the Report when a docker error message echoes the value`, async (t) => {
    const original = copyProject(t, "typed-js-handlers");

    const r = await standInRun(
      t,
      ["test", original, "--only", "syntax.parse"],
      {
        calls: [
          {
            match: "cp - *-loader1:/volume",
            exit: 1,
            stderr: `Error response from daemon: proxyconnect tcp: dial ${value}: connection refused\n`,
          },
        ],
      },
      { env: { [variable]: value } },
    );

    assert.equal(r.code, 2, r.stderr);
    const all = textsOf(r.reportDir, r.stderr);
    assert.match(all, /proxyconnect tcp/, "the failure is not in the Report");
    assert.ok(!all.includes(password), "the proxy password is readable");
  });
}
