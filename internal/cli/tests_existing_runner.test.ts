// Seam A with the stand-in docker: the start of tests.existing, when the
// runner the package.json names is not installed or not supported (spec 23,
// T14). The stand-in answers the container that reads the runner's manifest
// from the Working copy; no Suite container may start in any of these cases.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { findingsOf, type Full, oneExecution } from "./suites.testutil.ts";

const existing = "tests.existing";
const manifest = "cat /work/node_modules/mocha/package.json";

function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

// started are the names of the containers the Run made, without the prefix.
function started(r: StandInRun): string[] {
  const prefix = `jspf-${r.runID}-`;
  return r.docker
    .created()
    .containers.map((n) => (n.startsWith(prefix) ? n.slice(prefix.length) : n));
}

test("a runner the package.json names but the install did not leave is a Gate Finding, and no Suite starts", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", existing], {
    containers: [
      {
        match: { cmd: manifest },
        exit: 1,
        stderr: "cat: /work/node_modules/mocha/package.json: No such file\n",
      },
    ],
  });

  const s = report(r);
  const e = oneExecution(s, existing);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  const fs = findingsOf(s, existing);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.title, "test runner not installed");
  assert.equal(fs[0].gate, true);
  assert.equal(fs[0].confidence, "confirmed");
  assert.ok(
    fs[0].message.includes("node_modules/mocha does not exist"),
    fs[0].message,
  );
  // The runner's manifest was asked for, and nothing ran the tests.
  assert.ok(started(r).some((n) => n.startsWith("mochaprobe-")));
  assert.deepEqual(
    started(r).filter((n) => n.startsWith("tests-")),
    [],
  );
  assert.equal(r.code, 1);
  r.docker.assertNothingLeft();
});

test("a runner whose manifest is not a manifest is a Gate Finding too", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", existing], {
    containers: [{ match: { cmd: manifest }, stdout: "not json at all" }],
  });

  const s = report(r);
  const fs = findingsOf(s, existing);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.title, "test runner not installed");
  assert.ok(fs[0].message.includes("is not a package manifest"), fs[0].message);
  assert.deepEqual(
    started(r).filter((n) => n.startsWith("tests-")),
    [],
  );
});

for (const version of ["8.4.0", "13.0.0"]) {
  test(`Mocha ${version} is unsupported with its version in the reason, and no Suite starts`, async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(t, ["test", original, "--only", existing], {
      containers: [
        {
          match: { cmd: manifest },
          stdout: `{"name":"mocha","version":"${version}","bin":"./bin/mocha.js"}`,
        },
      ],
    });

    const s = report(r);
    const e = oneExecution(s, existing);
    assert.equal(e.status, "unsupported");
    assert.equal(e.reason_code, "test_runner_version_unsupported");
    assert.equal(
      e.reason,
      `Mocha ${version} is installed, and js-prueffactory supports Mocha 9 to 12`,
    );
    assert.deepEqual(findingsOf(s, existing), []);
    assert.deepEqual(
      started(r).filter((n) => n.startsWith("tests-")),
      [],
    );
    // An unsupported runner is no Gate, but the Run is not clean either.
    assert.equal(r.code, 2);
    r.docker.assertNothingLeft();
  });
}
