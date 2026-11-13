// Seam A with the stand-in docker: a secret across the 4 MiB cut of a command
// log is gone from the log (spec 21, review fix 2). The log of a command keeps
// its last 4 MiB; the secret begins in the middle of the point where it is cut,
// so that its tail would lead the file if the cut came before the redaction.
// The log is a header, stderr, the 16 bytes of "\n--- stdout ---\n" and stdout.
import assert from "node:assert/strict";
import { test } from "node:test";

import { eventsFilePath } from "./event_file.testutil.ts";
import {
  across,
  assertNoFragment,
  project,
  reportOf,
} from "./redact_before_cut.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const probeAnswer =
  '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n';

const logTrailer = "\n--- stdout ---\n".length;
const keptLog = 4 << 20;

// straddlesTheCut is a stderr whose log is over 4 MiB and whose cut falls in
// the middle of the secret.
const errorLine = "\nnpm error code E404\n";
const straddlesTheCut = () =>
  across("npm http fetch GET 200 ", keptLog - logTrailer - errorLine.length) +
  errorLine;

test("package.install: a secret across the 4 MiB cut of the install log is gone from the log", async (t) => {
  const original = project(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install"],
    {
      containers: [
        { match: { cmd: "npm ci" }, exit: 1, stderr: straddlesTheCut() },
        { match: { cmd: "mocha-probe.js" }, stdout: probeAnswer },
      ],
    },
  );

  const s = reportOf(r);
  const a = s.artifacts.find((x) => x.path.endsWith("/npm-install.log"));
  assert.ok(a, JSON.stringify(s.artifacts));
  assertNoFragment(r);
});

test("package.install: a secret across the 4 MiB cut of the lifecycle scripts log is gone from the log", async (t) => {
  const original = project(t, "failing-install-script");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install"],
    {
      containers: [
        {
          match: { name: "scripts-c-0002" },
          exit: 1,
          stderr: straddlesTheCut(),
        },
        { match: { cmd: "mocha-probe.js" }, stdout: probeAnswer },
      ],
    },
  );

  const s = reportOf(r);
  const a = s.artifacts.find((x) => x.path.endsWith("-scripts.log"));
  assert.ok(a, JSON.stringify(s.artifacts.map((x) => x.path)));
  assertNoFragment(r);
});

test("tests.existing: a secret across the 4 MiB cut of the test log is gone from the log", async (t) => {
  const original = project(t, "clean-mocha");
  const events =
    JSON.stringify({ ev: "end" }) + "\n"; /* the run ended without a test */

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install,tests.existing"],
    {
      containers: [
        {
          match: { cmd: "cat /work/node_modules/mocha/package.json" },
          stdout: '{"version":"11.7.0"}',
        },
        {
          match: { cmd: "mocha.js --reporter" },
          stderr: straddlesTheCut(),
          exit: 1,
        },
        {
          match: { name: "events-c-0002" },
          files: { [eventsFilePath]: events },
        },
      ],
    },
  );

  const s = reportOf(r);
  assert.ok(
    s.artifacts.some((x) => x.path.endsWith(".log")),
    JSON.stringify(s.artifacts.map((x) => x.path)),
  );
  assertNoFragment(r);
});
