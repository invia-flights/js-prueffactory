// Seam A with the stand-in docker (spec 17, ticket 03; T7): a project that
// sets Mocha's dry-run, which reports every test as passed without running it,
// has its tests run for real. The test container's command has no --dry-run
// and has --no-dry-run, and the Report lists the change as the Limitation
// test_command_override with fixed text. What the real Mocha does with the
// arguments is shown at the helper seam (test_events_mocha.test.ts) and by the
// Docker test on `mocha-dry-run`.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import {
  endLine,
  eventFileOf,
  foundLine,
  resultLine,
} from "./event_file.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { full, limitationOf, setTestScript } from "./suites.testutil.ts";

const existing = "tests.existing";

const dryRunText =
  "The project sets Mocha's dry-run, which reports every test as passed without running it. It is switched off, so that the results are real.";

const manifest = (version: string): Scenario["containers"] => [
  {
    match: { cmd: "cat /work/node_modules/mocha/package.json" },
    stdout: `{"name":"mocha","version":"${version}","bin":"./bin/mocha.js"}`,
  },
];

/**
 * run starts the Run of a copy of clean-mocha that `edit` changed. The
 * Suite's container ends with the events of one passing test; `events` are
 * the lines of the event file, which may start with a config event.
 */
async function run(
  t: TestContext,
  edit: (dir: string) => void,
  events: string[] = [foundLine(1), resultLine(1), endLine],
  version = "10.8.2",
): Promise<StandInRun> {
  const original = copyProject(t, "clean-mocha");
  edit(original);
  return standInRun(t, ["test", original, "--only", existing], {
    containers: [
      ...(manifest(version) ?? []),
      eventFileOf(Buffer.from(events.join(""))),
    ],
  });
}

// suiteCommand is the command of the container that runs the tests.
function suiteCommand(r: StandInRun): string {
  const c = r.docker
    .lines()
    .find((l) => /\bcreate\b.*\/bin\/mocha\.js/.test(l));
  assert.ok(c, `no test container in ${JSON.stringify(r.docker.lines())}`);
  return c;
}

function overrides(r: StandInRun): string[] {
  return full(r)
    .limitations.filter((l) => l.reason_code === "test_command_override")
    .map((l) => l.message);
}

test("a --dry-run in the test script is taken out of the command, --no-dry-run is passed, and the Report lists it", async (t) => {
  const r = await run(t, (dir) => {
    setTestScript(dir, "mocha --dry-run");
  });

  const cmd = suiteCommand(r);
  assert.doesNotMatch(cmd, /--dry-run/);
  assert.match(cmd, /--no-dry-run/);
  assert.ok(overrides(r).includes(dryRunText), overrides(r).join("\n"));
  assert.equal(
    overrides(r).filter((m) => m === dryRunText).length,
    1,
    "listed once",
  );
});

test("a dry-run in a config file, reported by the config event, is listed once for the Suite", async (t) => {
  const r = await run(
    t,
    (dir) => {
      writeFileSync(
        join(dir, ".mocharc.json"),
        `{ "spec": ["test/**/*.test.js"], "dry-run": true }\n`,
      );
    },
    [
      `{"ev":"config","bail":false,"dryRun":true}\n`,
      foundLine(1),
      resultLine(1),
      endLine,
    ],
  );

  assert.match(suiteCommand(r), /--no-dry-run/);
  assert.equal(
    overrides(r).filter((m) => m === dryRunText).length,
    1,
    overrides(r).join("\n"),
  );
});

test("a dry-run in the test script and in the config file is listed once", async (t) => {
  const r = await run(
    t,
    (dir) => {
      setTestScript(dir, "mocha --dry-run");
    },
    [
      `{"ev":"config","bail":false,"dryRun":true}\n`,
      foundLine(1),
      resultLine(1),
      endLine,
    ],
  );

  assert.equal(
    overrides(r).filter((m) => m === dryRunText).length,
    1,
    overrides(r).join("\n"),
  );
});

test("a project without dry-run has no such Limitation, and the run still passes --no-dry-run", async (t) => {
  const r = await run(t, () => undefined, [
    `{"ev":"config","bail":false,"dryRun":false}\n`,
    foundLine(1),
    resultLine(1),
    endLine,
  ]);

  assert.match(suiteCommand(r), /--no-dry-run/);
  assert.ok(!overrides(r).includes(dryRunText), overrides(r).join("\n"));
  assert.equal(
    limitationOf(full(r), "test_command_override")?.check_id,
    existing,
    "the general note of the run is still there",
  );
});
