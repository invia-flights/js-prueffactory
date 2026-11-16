import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { standInDocker, type Scenario } from "../testkit/docker.testutil.ts";
import { tempDir } from "../testkit/fs.testutil.ts";

import { preflightDocker } from "./preflight.ts";

interface Recorded {
  name: string;
  lastStderrLine: string;
  exitCode: number;
}

// The Go build's messages and exit codes for a Docker setup that cannot work,
// recorded from the frozen build in testdata/go-preflight.json. The recorded
// fake `docker` scripts are replaced by scenarios of the stand-in docker of
// the test kit that make the same answers; the expected texts are the Go
// build's.
const fixture = JSON.parse(
  readFileSync(new URL("testdata/go-preflight.json", import.meta.url), "utf8"),
) as { cases: Recorded[] };

// scenarios maps a recorded case to the scenario that reproduces it; null is
// no docker program on the PATH at all.
const scenarios: Record<string, Scenario | null> = {
  "missing docker CLI": null,
  "unreachable daemon": {
    calls: [
      {
        match: "*",
        exit: 1,
        stderr:
          "Cannot connect to the Docker daemon at unix:///x.sock. Is the docker daemon running?\n",
      },
    ],
  },
  "daemon too old": {
    daemon: {
      serverVersion: "19.03.0",
      apiVersion: "1.40",
      minApiVersion: "1.12",
    },
  },
};

function collect(): { stderr: PassThrough; text: () => string } {
  const stderr = new PassThrough();
  const chunks: Buffer[] = [];
  stderr.on("data", (p: Buffer) => chunks.push(p));
  return { stderr, text: () => Buffer.concat(chunks).toString() };
}

test("every recorded Docker setup failure has a scenario", () => {
  assert.deepEqual(
    fixture.cases.map((c) => c.name).sort(),
    Object.keys(scenarios).sort(),
  );
});

for (const c of fixture.cases) {
  test(`docker setup failure as in Go: ${c.name}`, async (t) => {
    const scenario = scenarios[c.name];
    assert.notEqual(scenario, undefined, `no scenario for ${c.name}`);
    const path =
      scenario === null ? tempDir(t) : standInDocker(t, scenario).dir;
    const out = collect();

    const got = await preflightDocker(
      (k) => (k === "PATH" ? path : ""),
      new AbortController().signal,
      out.stderr,
    );

    assert.equal(got, c.exitCode);
    assert.equal(out.text(), c.lastStderrLine + "\n");
  });
}

// Spec 21, ticket 24 (finding D9): an error of a docker call never repeats the
// call's arguments, so the Go build's "docker version --format failed" is now
// "docker version failed". Spec 25, ticket 18 (finding D15): the text says it in
// words, "reading the version of the Docker daemon failed", with no command.
// The recorded case "version unreadable" is dropped from go-preflight.json and
// its result is stated here.
test("a daemon whose version cannot be read says in words what failed, with the exit code and not the arguments", async (t) => {
  const docker = standInDocker(t, {
    calls: [
      {
        match: "version *",
        exit: 1,
        stderr:
          "Error response from daemon: client version 1.52 is too new. Maximum supported API version is 1.40\n",
      },
    ],
  });
  const out = collect();

  const got = await preflightDocker(
    (k) => (k === "PATH" ? docker.dir : ""),
    new AbortController().signal,
    out.stderr,
  );

  assert.equal(got, 3);
  assert.equal(
    out.text(),
    "js-prueffactory: the Docker daemon is not reachable: reading the version of the Docker daemon failed (exit 1): Error response from daemon: client version 1.52 is too new. Maximum supported API version is 1.40\n",
  );
});

test("a proxy password that the failing docker call echoes is not on stderr (spec 22, review of ticket 21)", async (t) => {
  const proxy =
    "http://builder:sk_prod_pxy9f3a7c1d5e8b2@proxy.example.invalid:3128";
  const docker = standInDocker(t, {
    calls: [
      {
        match: "version *",
        exit: 1,
        stderr: `error during connect: proxyconnect tcp: dial ${proxy}: refused\n`,
      },
    ],
  });
  const out = collect();

  const got = await preflightDocker(
    (k) => (k === "PATH" ? docker.dir : k === "HTTPS_PROXY" ? proxy : ""),
    new AbortController().signal,
    out.stderr,
  );

  assert.equal(got, 3);
  assert.match(out.text(), /proxyconnect tcp/);
  assert.doesNotMatch(out.text(), /sk_prod_pxy9f3a7c1d5e8b2/);
});

test("an interrupt during the Docker check exits 130", async (t) => {
  // The daemon never answers.
  const docker = standInDocker(t, { calls: [{ match: "*", hang: true }] });
  const out = collect();
  const ac = new AbortController();
  setTimeout(() => {
    ac.abort();
  }, 200);

  const got = await preflightDocker(
    (k) => (k === "PATH" ? docker.dir : ""),
    ac.signal,
    out.stderr,
  );

  assert.equal(got, 130);
  assert.equal(
    out.text(),
    "js-prueffactory: interrupted before the Run started, no Report was written\n",
  );
});

test("a reachable daemon gives the Driver and its facts", async (t) => {
  const docker = standInDocker(t, {
    daemon: { serverVersion: "29.4.0", apiVersion: "1.41" },
  });
  const got = await preflightDocker(
    (k) => (k === "PATH" ? docker.dir : ""),
    new AbortController().signal,
    new PassThrough(),
  );
  assert.ok(typeof got === "object");
  assert.equal(got.info.apiVersion, "1.41");
  assert.equal(got.base.name("x"), "jspf--x");
});
