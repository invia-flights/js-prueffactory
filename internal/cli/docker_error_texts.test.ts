// Spec 25, ticket 18 (finding D15): an error text of the Docker wrapper says
// in words what failed, which image could not be pulled and which kind of
// resource could not be made, and never the command line of the `docker`
// program. A reader of the Report has no use for `docker pull --quiet`; the
// words of the daemon, which follow, say why.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import type { Scenario } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// aCommand matches the name of a docker command in a text, with or without a
// flag after it.
const aCommand =
  /\bdocker (?:pull|create|start|exec|rm|cp|volume|network|info|version|inspect|image|logs|stop|ps|wait|kill)\b/;

const quick: Partial<Limits> = { pullRetryFirstMs: 20, pullRetrySecondMs: 20 };

/** reasons are the reason texts of the executions that ran, from report.json. */
function reasons(r: StandInRun): string[] {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { checks: { reason: string | null }[] };
  return raw.checks.flatMap((c) =>
    c.reason === null || c.reason.startsWith("left out by") ? [] : [c.reason],
  );
}

/** assertNoCommand fails when a reason or a line of stderr names a docker command. */
function assertNoCommand(r: StandInRun): void {
  const texts = [...reasons(r), ...r.stderr.split("\n")];
  const bad = texts.filter((x) => aCommand.test(x));
  assert.deepEqual(bad, [], "a text names a docker command");
}

function run(
  t: TestContext,
  scenario: Scenario,
  only: string,
): Promise<StandInRun> {
  const original = copyProject(t, "typed-js-handlers");
  return standInRun(t, ["test", original, "--only", only], scenario, {
    limits: quick,
  });
}

test("an image that cannot be pulled is reported in words, with the image and the daemon's line", async (t) => {
  const r = await run(
    t,
    {
      calls: [
        { match: "image inspect *", exit: 1 },
        {
          match: "pull --quiet *",
          exit: 1,
          stderr: "Error response from daemon: pull access denied\n",
        },
      ],
    },
    "security.secrets,package.manifest",
  );

  assert.equal(r.code, 2, r.stderr);
  const secrets = reasons(r).filter((x) => x.includes("gitleaks"));
  assert.equal(secrets.length, 1, reasons(r).join("\n"));
  assert.match(
    secrets[0] ?? "",
    /^cannot pull ghcr\.io\/gitleaks\/gitleaks@sha256:[0-9a-f]{64}: pulling the image failed \(exit 1\): Error response from daemon: pull access denied$/,
  );
  assertNoCommand(r);
});

test("a container that cannot be created is reported in words", async (t) => {
  const r = await run(
    t,
    {
      calls: [
        {
          match: "create --name *-syntax-c-0002 *",
          exit: 125,
          stderr: "Error response from daemon: stand-in cannot start\n",
        },
      ],
    },
    "syntax.parse",
  );

  assert.equal(r.code, 2, r.stderr);
  assert.deepEqual(reasons(r), [
    "creating the container failed (exit 125): Error response from daemon: stand-in cannot start",
  ]);
  assertNoCommand(r);
});

test("a toolset volume that cannot be created is reported in words", async (t) => {
  const r = await run(
    t,
    {
      calls: [
        {
          match: "volume create *jspf-toolset-*",
          exit: 1,
          stderr: "stand-in: no space left on device\n",
        },
      ],
    },
    "lint.typed",
  );

  assert.equal(r.code, 2, r.stderr);
  assert.match(
    reasons(r).join("\n"),
    /could not be prepared: creating the volume failed \(exit 1\): stand-in: no space left on device$/,
  );
  assertNoCommand(r);
});
