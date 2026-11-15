import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 22, ticket 15; D10): a remote daemon
// behind SSH or a proxy needs the SSH agent socket and the proxy variables in
// the environment of the docker CLI. No container gets them: a container runs
// project code, and the proxy values can hold credentials.

const password = "sk_prod_proxy_pw_41c7";

/** the variables that the docker CLI gets besides the ones of Docker itself, each with the value the lookup holds. */
const forwarded: Record<string, string> = {
  SSH_AUTH_SOCK: "/run/user/1000/agent-5513.sock",
  HTTP_PROXY: `http://ci:${password}@proxy.example.test:3128`,
  http_proxy: `http://ci:${password}@proxy.example.test:3129`,
  HTTPS_PROXY: `http://ci:${password}@proxy.example.test:3130`,
  https_proxy: `http://ci:${password}@proxy.example.test:3131`,
  NO_PROXY: "localhost,.internal.example.test",
  no_proxy: "localhost,.internal.example.test,10.0.0.0/8",
  ALL_PROXY: `socks5://ci:${password}@proxy.example.test:1080`,
  all_proxy: `socks5://ci:${password}@proxy.example.test:1081`,
};

const only = "package.manifest,package.install";

function run(t: TestContext, env: Record<string, string>): Promise<StandInRun> {
  const original = copyProject(t, "typed-js-handlers");
  return standInRun(t, ["test", original, "--only", only], {}, { env });
}

test("the docker CLI gets the SSH agent socket and the proxy variables, in the spelling the lookup gave", async (t) => {
  const r = await run(t, forwarded);
  const seen = r.docker.cliEnvironment();
  assert.ok(seen !== undefined, "the Run made no docker call");
  for (const [name, value] of Object.entries(forwarded)) {
    assert.equal(seen.get(name), value, `the CLI did not get ${name}`);
  }
});

test("no container and no file copied into a container carries one of them", async (t) => {
  const r = await run(t, forwarded);
  const lines = r.docker.lines();
  assert.ok(
    lines.some((l) => l.startsWith("create ")),
    "the Run created no container, so the test proves nothing",
  );
  const archives = r.docker.copiedArchives();
  assert.ok(archives.length > 0, "the Run copied no file into a container");
  for (const [name, value] of Object.entries(forwarded)) {
    for (const l of lines) {
      assert.ok(!l.includes(value), `a call carries the value of ${name}`);
      assert.ok(
        !/(^| )--env[= ]/.test(l) || !l.includes(name + "="),
        `a call hands ${name} to a container`,
      );
    }
    for (const a of archives) {
      assert.ok(
        !a.includes(value),
        `a file copied into a container carries the value of ${name}`,
      );
    }
  }
});

test("a variable that the lookup does not hold is not set for the CLI, not even as an empty string", async (t) => {
  const r = await run(t, {
    SSH_AUTH_SOCK: forwarded.SSH_AUTH_SOCK ?? "",
    HTTPS_PROXY: forwarded.HTTPS_PROXY ?? "",
    // held, but empty: the lookup does not hold a value
    ALL_PROXY: "",
  });
  const seen = r.docker.cliEnvironment();
  assert.ok(seen !== undefined, "the Run made no docker call");
  assert.equal(seen.get("SSH_AUTH_SOCK"), forwarded.SSH_AUTH_SOCK);
  assert.equal(seen.get("HTTPS_PROXY"), forwarded.HTTPS_PROXY);
  for (const name of [
    "HTTP_PROXY",
    "http_proxy",
    "https_proxy",
    "NO_PROXY",
    "no_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    assert.equal(seen.has(name), false, `${name} is set for the CLI`);
  }
});

test("the proxy values appear in no Report file and on neither stream", async (t) => {
  const r = await run(t, forwarded);
  assert.notEqual(r.reportDir, "", "the Run wrote no Report");
  const texts: [string, string][] = [
    ["stdout", r.stdout],
    ["stderr", r.stderr],
  ];
  for (const f of readdirSync(r.reportDir, { recursive: true })) {
    const file = join(r.reportDir, String(f));
    try {
      texts.push([String(f), readFileSync(file, "utf8")]);
    } catch {
      // a folder
    }
  }
  assert.ok(texts.length > 3, "the Report folder holds no files");
  for (const [where, text] of texts) {
    assert.ok(!text.includes(password), `${where} holds the proxy password`);
    assert.ok(
      !text.includes("proxy.example.test"),
      `${where} holds the proxy host`,
    );
    assert.ok(
      !text.includes(forwarded.SSH_AUTH_SOCK ?? ""),
      `${where} holds the agent socket`,
    );
  }
});
