// Seam A with the stand-in docker: what quality.unused tells about the
// project's own Knip configuration, about the ignore file of the project and
// about a config file that Knip cannot load (spec 19, ticket 14; findings Q10
// and Q4). The answers of Knip are recorded from the pinned Knip 6.43.0 on
// the test projects named in each test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";

import {
  acrossFromStart,
  assertNoFragment,
  project,
} from "./redact_before_cut.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  findingsOf,
  lintReport,
  oneExecution,
  artifactOf,
} from "./lint.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

const recorded = new URL("../checks/testdata/knip/", import.meta.url);

function recordedText(name: string): string {
  return readFileSync(new URL(name, recorded), "utf8");
}

// Knip 6.43.0 on testdata/projects/knip-gitignore with `--no-gitignore`:
// src/scratch.js is named by the ignore file of the project, nothing imports
// it, and knip.json ignores legacy/.
const gitignoreAnswer = `{"issues":[{"file":"src/scratch.js","binaries":[],"catalog":[],"catalogReferences":[],"dependencies":[],"devDependencies":[],"duplicates":[],"enumMembers":[],"exports":[],"files":[{"name":"src/scratch.js"}],"namespaceMembers":[],"optionalPeerDependencies":[],"types":[],"unlisted":[],"unresolved":[]}]}`;

const ownConfigText =
  "Knip used the project's own configuration `knip.json`. Files, exports and dependencies that it ignores are not reported.";

function knipCreateLines(lines: string[]): string[] {
  return lines.filter(
    (l) => l.startsWith("create ") && l.includes("knip/bin/knip.js"),
  );
}

test("every Knip call of a Run switches the ignore file of the project off", async (t) => {
  const original = copyProject(t, "mocha-config-unused");

  // The first report has an unresolved import in a Mocha config, so Knip
  // runs a second time with the files that Mocha loads as entry files.
  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { name: "knip-c-0002" },
          stdout: JSON.stringify({
            issues: [
              {
                file: "test/config/mocha-unit.js",
                unresolved: [{ name: "test/setup/unit.js", line: 1, col: 1 }],
              },
            ],
          }),
        },
        { match: { name: "knip-mocha-c-0002" }, stdout: '{"issues":[]}' },
      ],
    },
  );

  const calls = knipCreateLines(r.docker.lines());
  assert.equal(calls.length, 2, r.docker.lines().join("\n"));
  for (const line of calls) {
    assert.match(line, / --no-gitignore( |$)/, line);
  }
  const e = oneExecution(lintReport(r), "quality.unused");
  assert.ok(e.command.includes("--no-gitignore"), e.command.join(" "));
  assert.equal(r.code, 0, r.stderr);
});

test("an unused file that the ignore file names is a Finding, an ignored folder is none, and the Report names knip.json", async (t) => {
  const original = copyProject(t, "knip-gitignore");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        { match: { cmd: "knip/bin/knip.js" }, stdout: gitignoreAnswer },
      ],
    },
  );

  const s = lintReport(r);
  const e = oneExecution(s, "quality.unused");
  assert.equal(e.status, "completed", reasonOf(r, "quality.unused"));
  assert.deepEqual(
    findingsOf(s, "quality.unused").map((f) => [
      f.rule_id,
      f.locations[0]?.path,
    ]),
    [["unused-file", "src/scratch.js"]],
  );
  assert.deepEqual(
    s.limitations
      .filter((l) => l.reason_code === "project_knip_config_used")
      .map((l) => [l.check_id, l.message]),
    [["quality.unused", ownConfigText]],
  );
});

test("a project without a Knip config has no Limitation about one", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original, "--only", "quality.unused"]);

  const s = lintReport(r);
  assert.equal(oneExecution(s, "quality.unused").status, "completed");
  assert.deepEqual(
    s.limitations.filter((l) => l.reason_code === "project_knip_config_used"),
    [],
  );
});

test("the Inventory lists knip.json with its hash", async (t) => {
  const original = copyProject(t, "knip-gitignore");

  const r = await standInRun(t, [
    "test",
    original,
    "--only",
    "quality.suppressions",
  ]);

  const want = createHash("sha256")
    .update(readFileSync(join(original, "knip.json")))
    .digest("hex");
  assert.deepEqual(
    lintReport(r).inventory.file_hashes.filter((h) => h.path === "knip.json"),
    [{ path: "knip.json", role: "knip_config", sha256: want }],
  );
});

// Knip 6.43.0 on testdata/projects/colocated-tests-broken-config: the Mocha
// plugin cannot load .mocharc.js, which throws. Knip prints its report, says
// so on stderr and exits with 2.
test("a config file that Knip cannot load ends the Check partial and keeps the Findings of Knip's report", async (t) => {
  const original = copyProject(t, "colocated-tests-broken-config");
  const stderr = recordedText("6.43.0-config-throws.stderr.txt");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { cmd: "knip/bin/knip.js" },
          exit: 2,
          stdout: recordedText("6.43.0-config-throws.stdout.json"),
          stderr,
        },
      ],
    },
  );

  const s = lintReport(r);
  const e = oneExecution(s, "quality.unused");
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "project_config_not_loaded");
  assert.equal(
    reasonOf(r, "quality.unused"),
    "Knip could not load `.mocharc.js`, so its report may miss what that file would have added: `ERROR: Error loading .mocharc.js (config boom: this Mocha config cannot be loaded)`",
  );
  assert.deepEqual(
    findingsOf(s, "quality.unused")
      .map((f) => `${f.rule_id ?? ""} ${f.locations[0]?.path ?? ""}`)
      .sort(),
    [
      "unlisted-binary package.json",
      "unused-dev-dependency package.json",
      "unused-file src/a.spec.js",
    ],
  );
  // The whole of Knip's stderr is an artifact.
  const a = artifactOf(s, e, "knip.stderr.txt");
  assert.ok(a, JSON.stringify(s.artifacts));
  assert.equal(readFileSync(join(r.reportDir, a.path), "utf8"), stderr);
  assert.equal(r.code, 2, r.stderr);
});

test("without a readable report the reason shows Knip's first error line and nothing of the 5,000 bytes after it", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const stderr =
    "ERROR: Error loading /work/knip.js\nReason: config boom\n" +
    "later output ".repeat(400);
  assert.ok(stderr.length > 5000);

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { cmd: "knip/bin/knip.js" },
          exit: 2,
          stdout: "Configuration file load error? Visit https://knip.dev\n",
          stderr,
        },
      ],
    },
  );

  const e = oneExecution(lintReport(r), "quality.unused");
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "knip_failed");
  assert.equal(
    reasonOf(r, "quality.unused"),
    "Knip exited with 2: `ERROR: Error loading /work/knip.js`",
  );
  assert.deepEqual(findingsOf(lintReport(r), "quality.unused"), []);
});

test("a file name with Markdown and a 10 MiB stderr give a reason of one line that shows neither as Markdown", async (t) => {
  const original = copyProject(t, "colocated-tests-broken-config");
  const first =
    "ERROR: Error loading [open me](https://evil.example/x).js (**boom** `x`)";
  const stderr = first + "\n" + "later output of Knip\n".repeat(500_000);
  assert.ok(stderr.length > 10 * 1024 * 1024);

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { cmd: "knip/bin/knip.js" },
          exit: 2,
          stdout: recordedText("6.43.0-config-throws.stdout.json"),
          stderr,
        },
      ],
    },
  );

  const e = oneExecution(lintReport(r), "quality.unused");
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "project_config_not_loaded");
  const reason = reasonOf(r, "quality.unused");
  // The name is no path that is safe to show, and the line is one code span.
  assert.ok(
    reason.startsWith("Knip could not load `(path with unusual characters)`, "),
    reason,
  );
  // The text has a backtick, so the code span has a longer delimiter and the
  // link and the bold text inside it stay code.
  assert.ok(reason.includes(": ``ERROR: Error loading [open me]"), reason);
  assert.ok(reason.endsWith("``"), reason);
  assert.ok(reason.length < 500, String(reason.length));
  assert.doesNotMatch(reason, /[\n\r\t]/);
});

test("a secret across the cut of Knip's first error line is gone from the reason", async (t) => {
  const original = project(t, "typed-js-handlers");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { cmd: "knip/bin/knip.js" },
          exit: 2,
          stderr: acrossFromStart("tool crashed: ", 296) + "\nlater line\n",
        },
      ],
    },
  );

  assert.match(
    reasonOf(r, "quality.unused"),
    /^Knip exited with 2: `tool crashed: /,
  );
  assertNoFragment(r);
});

test("a stderr of several lines is one line in the reason of a failed Knip run", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { cmd: "knip/bin/knip.js" },
          exit: 2,
          stderr:
            "first line of the error\n\tat second line (file.js:1:2)\r\nthird line\n\nlast line of the error\n",
        },
      ],
    },
  );

  const reason = reasonOf(r, "quality.unused");
  assert.equal(reason, "Knip exited with 2: `first line of the error`");
  assert.doesNotMatch(r.stderr, /repaired trusted text/);
});

test("a second Knip run that fails keeps the end of its output in the Limitation and the whole output in an artifact", async (t) => {
  const original = copyProject(t, "mocha-config-unused");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { name: "knip-c-0002" },
          stdout: JSON.stringify({
            issues: [
              {
                file: "test/config/mocha-unit.js",
                unresolved: [{ name: "test/setup/unit.js", line: 1, col: 1 }],
              },
            ],
          }),
        },
        {
          match: { name: "knip-mocha-c-0002" },
          exit: 2,
          // The cause is at the end: a banner and long progress text come first.
          stderr:
            "knip 6.43.0 starting\n" +
            "reading the project\n".repeat(30) +
            "error: stand-in second run failed\nin /work/knip.json\n",
        },
      ],
    },
  );

  const s = lintReport(r);
  const limits = s.limitations.filter(
    (l) => l.reason_code === "knip_second_run_failed",
  );
  assert.equal(limits.length, 1, JSON.stringify(s.limitations));
  const message = limits[0]?.message ?? "";
  assert.match(
    message,
    /The end of its output: \.\.\.[^\n]*error: stand-in second run failed in \/work\/knip\.json\. The raw stdout and stderr are in /,
  );
  assert.ok(!message.includes("knip 6.43.0 starting"), message);
  assert.ok(!message.includes("\n"), "one line");
  // The whole output is kept as the Evidence of the call.
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { artifacts: { check_id: string; path: string }[] };
  const kept = raw.artifacts.filter(
    (a) => a.check_id === "quality.unused" && a.path.includes("knip-mocha"),
  );
  assert.equal(kept.length, 2, JSON.stringify(raw.artifacts));
  for (const a of kept) {
    assert.ok(message.includes(a.path), `${message} names ${a.path}`);
  }
  assert.equal(oneExecution(s, "quality.unused").status, "completed");
});

test("a secret across the cut of the error line of a failed second run is gone from the report", async (t) => {
  const original = project(t, "mocha-config-unused");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.unused"],
    {
      containers: [
        {
          match: { name: "knip-c-0002" },
          stdout: JSON.stringify({
            issues: [
              {
                file: "test/config/mocha-unit.js",
                unresolved: [{ name: "test/setup/unit.js", line: 1, col: 1 }],
              },
            ],
          }),
        },
        {
          match: { name: "knip-mocha-c-0002" },
          exit: 2,
          stderr: acrossFromStart("second run: ", 296) + "\nlater line\n",
        },
      ],
    },
  );

  assertNoFragment(r);
});
