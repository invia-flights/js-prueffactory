// Seam A with the stand-in docker: a secret with a zero-width or a control
// character inside it reaches the Evidence of a Finding, and neither report.md
// nor report.json holds it readable, with or without the character (spec 21,
// review fix 1). The renderer drops such a character, which would join the
// value again.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { eventsFilePath } from "./event_file.testutil.ts";
import {
  assertNoFragment,
  filesOf,
  project,
  reportOf,
  secret,
} from "./redact_before_cut.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

const testFile = "/work/test/add.test.js";

function scenario(events: string): Scenario {
  return {
    containers: [
      {
        match: { cmd: "cat /work/node_modules/mocha/package.json" },
        stdout: '{"version":"11.7.0"}',
      },
      { match: { cmd: "mocha.js --reporter" }, stdout: "", exit: 1 },
      {
        match: { name: "events-c-0002" },
        files: { [eventsFilePath]: events },
      },
    ],
  };
}

for (const [name, hidden] of [
  ["a zero-width space", "​"],
  ["a nul character", "\u0000"],
  ["a right-to-left override", "‮"],
  ["a form feed", "\f"],
] as const) {
  test(`tests.existing: a secret with ${name} inside it is not readable in the Evidence`, async (t) => {
    const original = project(t, "clean-mocha");
    const split = secret.slice(0, 14) + hidden + secret.slice(14);
    const events =
      JSON.stringify({
        ev: "file_fail",
        file: testFile,
        text: `Error: boom ${split} and again ${split}.`,
      }) + "\n";

    const r = await standInRun(
      t,
      ["test", original, "--only", "package.install,tests.existing"],
      scenario(events),
    );

    const s = reportOf(r);
    assert.ok(
      s.findings.some((f) => f.evidence.length > 0),
      JSON.stringify(s.findings),
    );
    assertNoFragment(r);
    // The value must not come back when a reader drops the character.
    for (const file of filesOf(r.reportDir)) {
      if (!/report\.(md|json)$/.test(file)) {
        continue;
      }
      const dropped = readFileSync(file, "utf8").replace(
        /[\p{Cc}\p{Cf}\u{2028}\u{2029}]/gu,
        "",
      );
      assert.ok(!dropped.includes(secret.slice(0, 14)), file);
      assert.ok(!dropped.includes(secret.slice(14)), file);
    }
  });
}
