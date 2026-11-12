import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import type { Scenario } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  assertCleanedUp,
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 16, ticket 13; D2): every tool image is
// pulled on its own, with up to three attempts, and an image that cannot be
// pulled costs only the executions that need it. Every test runs the Checks of
// typed-js-handlers that sit on different images next to one that needs none:
// package.install runs in the Node image, security.secrets in the gitleaks
// image, package.manifest in no container.

const only = "package.manifest,package.install,security.secrets";

// The waits between the attempts, shortened. The test of the waits themselves
// states a pair of its own.
const quick: Partial<Limits> = { pullRetryFirstMs: 20, pullRetrySecondMs: 20 };

const gitleaks = /ghcr\.io\/gitleaks\/gitleaks@sha256:[0-9a-f]{64}/;

/** unreachable makes every pull of the images whose name has `image` answer with `line`. */
function pullFails(
  image: string,
  line: string,
): NonNullable<Scenario["calls"]> {
  return [
    { match: `image inspect *${image}*`, exit: 1 },
    { match: `pull --quiet *${image}*`, exit: 1, stderr: `${line}\n` },
  ];
}

function run(
  t: TestContext,
  scenario: Scenario,
  limits: Partial<Limits> = quick,
  args = only,
): Promise<StandInRun> {
  const original = copyProject(t, "typed-js-handlers");
  return standInRun(t, ["test", original, "--only", args], scenario, {
    limits,
  });
}

function checkOf(r: StandInRun, id: string): StandInRun["report"]["checks"][0] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

/** pulls are the calls that tried to pull an image whose name has `image`. */
function pulls(r: StandInRun, image: string): string[] {
  return r.docker
    .lines()
    .filter((l) => l.startsWith("pull ") && l.includes(image));
}

interface RawArtifact {
  path: string;
  check_id: string;
}

/** evidenceOf is the text of the artifact that holds the daemon's line for a Check. */
function evidenceOf(r: StandInRun, checkID: string): string {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { artifacts: RawArtifact[] };
  const mine = raw.artifacts.filter(
    (a) => a.check_id === checkID && a.path.endsWith("image-pull.txt"),
  );
  assert.equal(mine.length, 1, `one pull artifact for ${checkID}`);
  return readFileSync(join(r.reportDir, mine[0]?.path ?? ""), "utf8");
}

// What the user sees of an image that could not be pulled: its executions end
// without a result, for a reason of the infrastructure that names the image,
// and everything that does not need the image completes.
function assertOnlyGitleaksLost(r: StandInRun, daemonLine: string): void {
  assert.equal(r.code, 2, r.stderr);
  assert.equal(r.report.run.status, "incomplete");
  const secrets = checkOf(r, "security.secrets");
  assert.equal(secrets.status, "infrastructure_error");
  assert.equal(secrets.reason_code, "image_pull_failed");
  assert.match(
    reasonOf(r, "security.secrets"),
    new RegExp(`^the image ${gitleaks.source} could not be pulled$`),
  );
  assert.equal(evidenceOf(r, "security.secrets"), `${daemonLine}\n`);
  // The tests of the project and every other Check do not need that image.
  assert.equal(checkOf(r, "package.manifest").status, "completed");
  assert.equal(checkOf(r, "package.install").status, "completed");
  // The Snapshot was streamed with the image that was pulled.
  assert.ok(
    r.docker.lines().some((l) => l.includes("cp - ")),
    "the Snapshot was not streamed into its volume",
  );
  assertCleanedUp(r);
}

test("a tool image that answers 503 every time is tried three times and costs only the Checks that need it", async (t) => {
  const line =
    "Error response from daemon: received unexpected HTTP status: 503 Service Unavailable";
  const r = await run(t, { calls: pullFails("gitleaks", line) });

  assert.equal(pulls(r, "gitleaks").length, 3, pulls(r, "gitleaks").join("\n"));
  assertOnlyGitleaksLost(r, line);
});

test("a pull that fails once and then works is a complete Run with two attempts", async (t) => {
  const r = await run(t, {
    calls: [
      { match: "image inspect *gitleaks*", exit: 1 },
      {
        match: "pull --quiet *gitleaks*",
        exit: 1,
        stderr: "Error response from daemon: 503 Service Unavailable\n",
        times: 1,
      },
    ],
  });

  assert.equal(pulls(r, "gitleaks").length, 2, pulls(r, "gitleaks").join("\n"));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.report.run.status, "completed");
  assert.equal(checkOf(r, "security.secrets").status, "completed");
  assertCleanedUp(r);
});

test("the waits between the attempts are 2 and 10 seconds", async (t) => {
  // The table of limits holds the two waits; the default is what a user gets.
  const { defaultLimits } = await import("../limits/limits.ts");
  assert.equal(defaultLimits.pullRetryFirstMs, 2_000);
  assert.equal(defaultLimits.pullRetrySecondMs, 10_000);
  // And a Run waits for them: with a wait of 400 ms each, three attempts take
  // at least 800 ms.
  const started = performance.now();
  await run(
    t,
    { calls: pullFails("gitleaks", "503 Service Unavailable") },
    { pullRetryFirstMs: 400, pullRetrySecondMs: 400 },
  );
  assert.ok(performance.now() - started >= 800);
});

for (const [what, line] of [
  [
    "does not exist",
    "Error response from daemon: manifest for ghcr.io/gitleaks/gitleaks not found: manifest unknown: manifest unknown",
  ],
  [
    "is denied",
    "Error response from daemon: pull access denied for ghcr.io/gitleaks/gitleaks, repository does not exist or may require 'docker login': denied: requested access to the resource is denied",
  ],
] as const) {
  test(`an answer that the image ${what} is not tried again`, async (t) => {
    const r = await run(t, { calls: pullFails("gitleaks", line) });

    assert.equal(pulls(r, "gitleaks").length, 1, pulls(r, "gitleaks").join());
    assertOnlyGitleaksLost(r, line);
  });
}

test("the daemon's line in the Evidence is redacted like other tool text", async (t) => {
  // A registry that echoes a secret of the project into its error text.
  const original = copyProject(t, "typed-js-handlers");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    join(original, ".env"),
    "API_TOKEN=sk_prod_9f8e7d6c5b4a39281706f5e4d3c2b1a0\n",
  );
  const r = await standInRun(
    t,
    ["test", original, "--only", only],
    {
      calls: pullFails(
        "gitleaks",
        "denied: token sk_prod_9f8e7d6c5b4a39281706f5e4d3c2b1a0 rejected",
      ),
    },
    { limits: quick },
  );

  const text = evidenceOf(r, "security.secrets");
  assert.doesNotMatch(text, /sk_prod_9f8e7d6c/);
  assert.match(text, /denied: token .* rejected/);
  assert.doesNotMatch(reasonOf(r, "security.secrets"), /denied|token/);
});

test("the progress lines of a pull that fails carry no text of the registry", async (t) => {
  const canary = "canary-text-of-the-registry";
  const r = await run(t, {
    calls: pullFails("gitleaks", `Error response from daemon: ${canary}`),
  });

  assert.doesNotMatch(r.stderr, new RegExp(canary));
  assert.match(
    r.stderr,
    /pulling image \S*gitleaks\S* failed; trying again in/,
  );
  assert.match(r.stderr, /image \S*gitleaks\S* could not be pulled/);
  // The line stays where the redaction of the Report reaches it.
  assert.match(evidenceOf(r, "security.secrets"), new RegExp(canary));
});

test("a Node image that cannot be pulled costs the Checks that need it, and the Snapshot still reaches Docker with the other image", async (t) => {
  const line =
    "Error response from daemon: received unexpected HTTP status: 503";
  const r = await run(t, { calls: pullFails("node@", line) });

  assert.equal(r.code, 2, r.stderr);
  const install = checkOf(r, "package.install");
  assert.equal(install.status, "infrastructure_error");
  assert.equal(install.reason_code, "image_pull_failed");
  assert.match(
    reasonOf(r, "package.install"),
    /^the image node@sha256:[0-9a-f]{64} could not be pulled$/,
  );
  assert.equal(evidenceOf(r, "package.install"), `${line}\n`);
  // gitleaks needs only its own image: it runs, and so does the manifest Check.
  assert.equal(checkOf(r, "security.secrets").status, "completed");
  assert.equal(checkOf(r, "package.manifest").status, "completed");
  // The Snapshot volume was filled by a container of the gitleaks image.
  const loader = r.docker
    .lines()
    .find((l) => l.startsWith("create ") && l.includes("-loader"));
  assert.match(loader ?? "", gitleaks);
  assertCleanedUp(r);
});
