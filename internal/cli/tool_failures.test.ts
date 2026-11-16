import assert from "node:assert/strict";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { maxProjectFileBytes } from "../checks/readcap.ts";
import { tempDir } from "./cli.testutil.ts";
import { findingsOf, lintReport, oneExecution } from "./lint.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInDocker } from "../testkit/docker.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: a tool that ends a Check only in part, and
// the helpers that cannot start or are cancelled. The tests pin what `main`
// does; the Limitation of a failed second Knip run holds the end of Knip's
// output (spec 25, ticket 17).
// The out-of-memory cases are in tool_failures_oom.test.ts and those of
// lint.typed in tool_failures_lint_typed.test.ts.

// quality.unused: Knip runs a second time when Mocha loads files that it could
// not see. The first run reports an unresolved import in a Mocha config that
// names such a file.

test("a second Knip run that fails keeps the result of the first run and adds the Limitation knip_second_run_failed", async (t) => {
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
              {
                file: "src/unused.js",
                files: [{ name: "src/unused.js", line: 1, col: 1 }],
              },
            ],
          }),
        },
        {
          match: { name: "knip-mocha-c-0002" },
          exit: 1,
          stderr: "knip: stand-in second run failed\n",
        },
      ],
    },
  );

  const s = lintReport(r);
  const e = oneExecution(s, "quality.unused");
  // The first report, corrected as far as it goes, is still the result.
  assert.equal(e.status, "completed");
  assert.deepEqual(
    findingsOf(s, "quality.unused").map((f) => [
      f.rule_id,
      f.locations[0]?.path,
    ]),
    [["unused-file", "src/unused.js"]],
  );
  assert.ok(
    !e.command.includes("--config"),
    `the command is the first run's: ${e.command.join(" ")}`,
  );
  const limits = s.limitations.filter(
    (l) => l.reason_code === "knip_second_run_failed",
  );
  assert.equal(limits.length, 1, JSON.stringify(s.limitations));
  assert.equal(limits[0]?.check_id, "quality.unused");
  assert.match(limits[0].message, /second run/);
  // Spec 25, ticket 17: the end of what Knip printed says why it failed.
  assert.match(
    limits[0].message,
    /The end of its output: knip: stand-in second run failed\. /,
  );
  // Both Knip containers ran.
  const created = r.docker.created().containers;
  assert.equal(created.filter((n) => n.endsWith("-knip-c-0002")).length, 1);
  assert.equal(
    created.filter((n) => n.endsWith("-knip-mocha-c-0002")).length,
    1,
  );
  assert.equal(r.code, 0, r.stderr);
});

// quality.size reads the host-side Snapshot copy and starts no container, so
// the test makes one file of the copy unreadable while the Run goes, and adds
// a file over the read limit.

test("quality.size with an answer for only part of the files is partial, names the file it could not read and carries the Limitation for the file it did not read", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  writeFileSync(
    join(original, "src", "big.js"),
    Buffer.alloc(maxProjectFileBytes + 5, "a"),
  );
  const tmp = tempDir(t);
  let removed = false;

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.size"],
    {},
    {
      env: { TMPDIR: tmp },
      onStderrLine: (line) => {
        // The Snapshot copy is the only folder of the Run's TMPDIR.
        if (!removed && line.includes(" running quality.size ")) {
          removed = true;
          const [copy] = readdirSync(tmp);
          assert.ok(copy, "no Snapshot copy in the Run's TMPDIR");
          rmSync(join(tmp, copy, "snapshot", "src", "handler.js"));
        }
      },
    },
  );

  assert.ok(removed, "the Check did not start");
  const s = lintReport(r);
  const e = oneExecution(s, "quality.size");
  assert.equal(e.status, "partial");
  assert.equal(e.reason_code, "check_could_not_run_on_some_files");
  assert.match(
    e.reason ?? "",
    /^1 file\(s\) could not be read and are not counted, for example src\/handler\.js: no such file or directory$/,
  );
  const limits = s.limitations.filter((l) => l.check_id === "quality.size");
  assert.deepEqual(
    limits.map((l) => [l.reason_code, l.message]),
    [
      [
        "files_too_large_to_read",
        "1 file(s) are over 16 MiB and were not read: src/big.js",
      ],
    ],
  );
  // The files that could be read are counted: package.json and the lockfile.
  assert.ok(
    s.metrics.some(
      (m) =>
        m.check_id === "quality.size" &&
        m.name === "lines.file_class:source" &&
        m.value === 19,
    ),
  );
  assert.equal(e.gate, 0);
  assert.equal(r.code, 2, r.stderr);
});

// A helper is a script of the tool that runs in a container, such as
// syntax-parse.js of syntax.parse.

test("a helper whose container cannot be created is a tool failure of the Check and no Finding of the project", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original, "--only", "syntax.parse"], {
    calls: [
      {
        match: "create --name *-syntax-c-0002 *",
        exit: 125,
        stderr: "Error response from daemon: stand-in cannot start\n",
      },
    ],
  });

  const s = lintReport(r);
  const e = oneExecution(s, "syntax.parse");
  assert.equal(e.status, "infrastructure_error");
  assert.equal(e.reason_code, "docker_error");
  assert.equal(
    e.reason,
    "creating the container failed (exit 125): Error response from daemon: stand-in cannot start",
  );
  assert.deepEqual(findingsOf(s, "syntax.parse"), []);
  assert.equal(e.gate, 0);
  assert.equal(r.report.run.status, "incomplete");
  assert.equal(r.code, 2, r.stderr);
});

test("a helper that ends with a context error because the Run was cancelled is cancelled, not a failure of the project", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const ctl = new AbortController();

  // The helper never answers; the Run is cancelled once its container runs,
  // not after a guess of how long that takes.
  const docker = standInDocker(t, {
    containers: [{ match: { cmd: "/jspf/syntax-parse.js" }, hang: true }],
  });
  const waiting = setInterval(() => {
    if (
      docker
        .lines()
        .some((l) => l.startsWith("start --attach ") && l.includes("-syntax-"))
    ) {
      clearInterval(waiting);
      ctl.abort();
    }
  }, 20);
  t.after(() => {
    clearInterval(waiting);
  });

  const r = await standInRun(
    t,
    ["test", original, "--only", "syntax.parse"],
    {},
    { signal: ctl.signal, docker },
  );

  const s = lintReport(r);
  const e = oneExecution(s, "syntax.parse");
  assert.equal(e.status, "cancelled");
  assert.equal(e.reason_code, "cancelled");
  assert.equal(e.reason, "the Run was cancelled");
  assert.deepEqual(findingsOf(s, "syntax.parse"), []);
  assert.equal(e.gate, 0);
  assert.equal(r.report.run.status, "cancelled");
  assert.equal(r.code, 130, r.stderr);
  r.docker.assertNothingLeft();
});
