// Seam A with the stand-in docker: a 404 of a registry for a package of the
// project (spec gates-only-for-real-defects, X3, ticket 14). A registry answers
// 404, not 401, for a private package when the request carries no credentials,
// so the install is `blocked` when the package is scoped or when the registry
// is not the public one. An unscoped package of the public registry, and
// ETARGET, stay the Gate `version-not-found`. The container answers are
// outputs of the real npm, recorded in testdata/npm/ with the version of npm in
// their name: npm 11.17.0 on small invented projects. The private registry of
// two samples answered from a server on the recording machine, whose address
// was replaced by the invented host registry.corp.example.invalid. The sample
// registry-503-npmrc-registry was recorded with the local npm 11.17.0 (on the
// developer's machine, not in the Run's container) against a local server
// that answers every request with 503, with `npm install --loglevel http`
// and the registry set in the project's .npmrc; the address and the folder of
// npm's log were replaced.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";
import { findingsOf, full, oneExecution } from "./suites.testutil.ts";

const install = "package.install";
const npmVersion = "11.17.0";
const privateHost = "registry.corp.example.invalid";
const download = { cmd: "npm ci" };
const credentialsSentence =
  "a registry answers 404 for a private package when the request carries no credentials";

function sample(name: string): { stderr: string; stdout: string } {
  const file = (stream: string): string =>
    readFileSync(
      join(
        import.meta.dirname,
        "testdata",
        "npm",
        `${npmVersion}-${name}.${stream}.txt`,
      ),
      "utf8",
    );
  return { stderr: file("stderr"), stdout: file("stdout") };
}

// assertBlocked asserts that the install is blocked for missing credentials,
// without a Gate, and that the Run exits 2. It returns the reason.
function assertBlocked(r: StandInRun): string {
  const s = full(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "blocked", JSON.stringify(e));
  assert.equal(e.reason_code, "missing_registry_credentials");
  assert.equal(e.gate, 0);
  assert.deepEqual(findingsOf(s, install), []);
  assert.equal(r.code, 2, r.stderr);
  const reason = reasonOf(r, install);
  assert.ok(reason.includes(credentialsSentence), reason);
  return reason;
}

// assertVersionNotFound asserts the Gate version-not-found and exit code 1.
function assertVersionNotFound(r: StandInRun): void {
  assert.equal(r.code, 1, r.stderr);
  const s = full(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  const fs = findingsOf(s, install);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.rule_id, "version-not-found");
  assert.equal(fs[0].gate, true);
}

// runWith runs the install of a copy of clean-mocha against a container that
// answers the first step with a sample, after the test changed the copy.
async function runWith(
  t: Parameters<typeof copyProject>[0],
  answer: { stderr: string; stdout: string },
  prepare: ((dir: string) => void) | null = null,
  only = install,
): Promise<StandInRun> {
  const original = copyProject(t, "clean-mocha");
  prepare?.(original);
  return standInRun(t, ["test", original, "--only", only], {
    containers: [{ match: download, exit: 1, ...answer }],
  });
}

test("a 404 for a scoped package is blocked, and the reason says why a registry answers 404", async (t) => {
  const r = await runWith(t, sample("registry-404-scoped"));

  const reason = assertBlocked(r);
  assert.ok(reason.includes("@jspf-acme-zz/private-lib"), reason);
  r.docker.assertNothingLeft();
});

test("a 404 for an unscoped package of the public registry stays the Gate version-not-found", async (t) => {
  const r = await runWith(t, sample("registry-404-unscoped-public"));

  assertVersionNotFound(r);
});

test("ETARGET stays the Gate version-not-found", async (t) => {
  const r = await runWith(t, sample("registry-etarget"));

  assertVersionNotFound(r);
});

test("a 404 from a registry that is not the public one is blocked, and the reason names its host", async (t) => {
  const r = await runWith(t, sample("registry-404-npmrc-registry"), (dir) => {
    writeFileSync(join(dir, ".npmrc"), `registry=https://${privateHost}/\n`);
  });

  const reason = assertBlocked(r);
  assert.ok(reason.includes(privateHost), reason);
  assert.ok(reason.includes("jspf-internal-lib"), reason);
});

test("a 404 for a tarball that the lockfile sends to a registry that is not the public one is blocked", async (t) => {
  const r = await runWith(t, sample("registry-404-lockfile-resolved"));

  assertBlocked(r);
});

test("an unscoped package is blocked when the project's .npmrc sets another registry for it, whatever npm's lines show", async (t) => {
  const r = await runWith(t, sample("registry-404-unscoped-public"), (dir) => {
    writeFileSync(join(dir, ".npmrc"), `registry=https://${privateHost}/\n`);
  });

  assertBlocked(r);
});

test("an unscoped package is blocked when the lockfile's resolved host for it is not the public registry", async (t) => {
  const r = await runWith(t, sample("registry-404-unscoped-public"), (dir) => {
    const file = join(dir, "package-lock.json");
    const lock = JSON.parse(readFileSync(file, "utf8")) as {
      packages: Record<string, unknown>;
    };
    lock.packages["node_modules/jspf-no-such-package-zzqx"] = {
      version: "1.0.0",
      resolved: `https://${privateHost}/jspf-no-such-package-zzqx/-/jspf-no-such-package-zzqx-1.0.0.tgz`,
    };
    writeFileSync(file, JSON.stringify(lock));
  });

  assertBlocked(r);
});

test("an unscoped package whose lockfile entry and .npmrc name the public registry stays the Gate", async (t) => {
  const r = await runWith(t, sample("registry-404-unscoped-public"), (dir) => {
    writeFileSync(
      join(dir, ".npmrc"),
      "registry=https://registry.npmjs.org/\n",
    );
    const file = join(dir, "package-lock.json");
    const lock = JSON.parse(readFileSync(file, "utf8")) as {
      packages: Record<string, unknown>;
    };
    lock.packages["node_modules/jspf-no-such-package-zzqx"] = {
      version: "1.0.0",
      resolved:
        "https://registry.npmjs.org/jspf-no-such-package-zzqx/-/jspf-no-such-package-zzqx-1.0.0.tgz",
    };
    writeFileSync(file, JSON.stringify(lock));
  });

  assertVersionNotFound(r);
});

test("a package name and a host with Markdown reach the reason as placeholders, and a token of the .npmrc never reaches the Report", async (t) => {
  const { stderr, stdout } = sample("registry-404-scoped");
  const token = "sk_prod_registrytoken0123456789abcdef";
  const r = await runWith(
    t,
    {
      stderr: stderr.replaceAll(
        "@jspf-acme-zz/private-lib",
        "@x/y`](https://evil.example.invalid)",
      ),
      stdout,
    },
    (dir) => {
      writeFileSync(
        join(dir, ".npmrc"),
        `registry=https://${privateHost}/\n//${privateHost}/:_authToken=${token}\n`,
      );
    },
  );

  const reason = assertBlocked(r);
  assert.ok(!reason.includes("](") && !reason.includes("`"), reason);
  assert.ok(!reason.includes("evil.example.invalid"), reason);
  const text = readFileSync(join(r.reportDir, "report.json"), "utf8");
  assert.ok(!text.includes(token));
});

test("a 503 from the registry of the project's .npmrc stays an infrastructure error, not blocked and not a Gate (recorded with the local npm 11.17.0 against a local server that answers 503)", async (t) => {
  const r = await runWith(t, sample("registry-503-npmrc-registry"), (dir) => {
    writeFileSync(join(dir, ".npmrc"), `registry=https://${privateHost}/\n`);
  });

  const s = full(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "infrastructure_error", JSON.stringify(e));
  assert.equal(e.reason_code, "registry_unreachable");
  assert.equal(e.gate, 0);
  assert.deepEqual(findingsOf(s, install), []);
  assert.ok(!reasonOf(r, install).includes(credentialsSentence));
  assert.equal(r.code, 2, r.stderr);
});

test("the Checks that need the install are blocked with the same reason code", async (t) => {
  const r = await runWith(
    t,
    sample("registry-404-scoped"),
    null,
    `${install},deps.tree`,
  );

  const s = full(r);
  const e = oneExecution(s, "deps.tree");
  assert.equal(e.status, "blocked");
  assert.equal(e.reason_code, "missing_registry_credentials");
  assert.ok((e.reason ?? "").includes(credentialsSentence), e.reason ?? "");
});
