// Seam A with the stand-in docker: a tool that fails with several lines on
// stderr gives a reason on one line, and the engine has no trusted field to
// repair (spec 21, review fix 5). standInRun fails a test whose Report counts
// report_completeness.trusted_text_repaired above 0, so each test only has to
// run the Check and look at the reason.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Match } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

const stderr =
  "first line of the error\n\tat second line (file.js:1:2)\r\nthird line\n\nlast line of the error\n";

interface Case {
  check: string;
  project: string;
  match: Match;
  reasonStart: RegExp;
}

const cases: Case[] = [
  {
    check: "package.install",
    project: "clean-mocha",
    match: { cmd: "npm --version" },
    reasonStart: /^`npm --version` exited with 2 in the Node image: /,
  },
  {
    check: "deps.tree",
    project: "clean-mocha",
    match: { cmd: "npm ls --all --json" },
    reasonStart: /: first line/,
  },
  {
    check: "quality.unused",
    project: "typed-js-handlers",
    match: { cmd: "knip/bin/knip.js" },
    reasonStart: /^Knip exited with 2: /,
  },
  {
    check: "syntax.parse",
    project: "clean-mocha",
    match: { cmd: "/jspf/syntax-parse.js" },
    reasonStart: /^the syntax helper exited with 2: /,
  },
];

for (const c of cases) {
  test(`${c.check}: a tool's stderr with several lines is one line in the reason and repairs nothing`, async (t) => {
    const original = copyProject(t, c.project);

    const r = await standInRun(t, ["test", original, "--only", c.check], {
      containers: [{ match: c.match, exit: 2, stderr }],
    });

    const reason = reasonOf(r, c.check);
    assert.match(reason, c.reasonStart, r.stderr);
    assert.doesNotMatch(reason, /[\n\r\t]/, JSON.stringify(reason));
    assert.match(
      reason,
      /first line of the error .*last line of the error$/,
      reason,
    );
    assert.doesNotMatch(r.stderr, /repaired trusted text/);
  });
}
