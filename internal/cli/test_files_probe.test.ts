// Seam A with the stand-in docker: the probe that package.install ends with,
// which asks the project's own Mocha which files it loads (spec 23, T14). One
// test per branch of the answer: files, no files, a failed probe and an answer
// that cannot be read. colocated-tests has specs next to the code, so the
// files the probe names move from Source code to Test code.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { type Full, limitationOf, oneExecution } from "./suites.testutil.ts";

const install = "package.install";
const probe = "mocha-probe.js";

function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

// probeRun runs the install of colocated-tests, whose probe the stand-in
// answers with the given container answer.
async function probeRun(
  t: Parameters<typeof standInRun>[0],
  answer: { exit?: number; stdout?: string; stderr?: string },
): Promise<{ r: StandInRun; s: Full }> {
  const original = copyProject(t, "colocated-tests");
  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [{ match: { cmd: probe }, ...answer }],
  });
  assert.ok(
    r.docker.lines().some((l) => l.includes(`node /jspf/${probe} `)),
    "the probe did not run",
  );
  return { r, s: report(r) };
}

const marker = "@@JSPF-PROBE@@";

test("a probe that returns files moves them to Test code and counts them per suite", async (t) => {
  const { r, s } = await probeRun(t, {
    // Whatever the project's config printed comes before the answer's line.
    stdout:
      "config loaded\n" +
      marker +
      JSON.stringify({
        ok: true,
        noFiles: false,
        spec: ["/work/src/a.spec.js", "/work/node_modules/x/y.spec.js"],
        file: [],
        require: ["/work/src/setup.js"],
        import: [],
      }) +
      "\n",
  });

  assert.equal(oneExecution(s, install).status, "completed");
  const moved = s.inventory.moved_test_files.map(
    (m) => `${m.path}:${m.kind}:${m.suite}`,
  );
  // The file in node_modules is dropped, and src/ab-test.js, which the probe
  // did not name, stays Source code.
  assert.deepEqual(moved.sort(), [
    "src/a.spec.js:spec:scripts.test",
    "src/setup.js:require:scripts.test",
  ]);
  const m = s.metrics.find((x) => x.name === "test_files.moved:scripts.test");
  assert.equal(m?.value, 2);
  assert.equal(m.check_id, install);
  assert.equal(limitationOf(s, "test_files_not_resolved"), undefined);
  r.docker.assertNothingLeft();
});

test("a probe that returns no files leaves the static classes and says nothing", async (t) => {
  const { r, s } = await probeRun(t, {
    stdout:
      marker +
      JSON.stringify({
        ok: true,
        noFiles: true,
        spec: [],
        file: [],
        require: [],
        import: [],
      }) +
      "\n",
  });

  assert.equal(oneExecution(s, install).status, "completed");
  assert.deepEqual(s.inventory.moved_test_files, []);
  assert.equal(
    s.metrics.some((x) => x.name.startsWith("test_files.moved")),
    false,
  );
  assert.equal(limitationOf(s, "test_files_not_resolved"), undefined);
  r.docker.assertNothingLeft();
});

test("a probe that fails gives the reason in a Limitation and moves nothing", async (t) => {
  const { r, s } = await probeRun(t, {
    exit: 1,
    stdout:
      marker +
      JSON.stringify({
        ok: false,
        code: "load_failed",
        error: "config boom\n  at /work/.mocharc.js:3",
      }) +
      "\n",
  });

  const l = limitationOf(s, "test_files_not_resolved");
  assert.ok(l, JSON.stringify(s.limitations));
  assert.equal(l.check_id, install);
  for (const want of [
    "scripts.test",
    "Mocha's option loader failed",
    "config boom",
  ]) {
    assert.ok(l.message.includes(want), `${l.message} lacks ${want}`);
  }
  assert.deepEqual(s.inventory.moved_test_files, []);
  // The install itself is not blamed for the probe.
  assert.equal(oneExecution(s, install).status, "completed");
  assert.equal(r.code, 0, r.stderr);
});

test("a probe that crashes without an answer gives its exit code and stderr in the Limitation", async (t) => {
  const { s } = await probeRun(t, {
    exit: 134,
    stderr: "FATAL ERROR: heap out of memory\n",
  });

  const l = limitationOf(s, "test_files_not_resolved");
  assert.ok(l, JSON.stringify(s.limitations));
  assert.ok(
    l.message.includes(
      "the probe gave no answer (exit code 134): FATAL ERROR: heap out of memory",
    ),
    l.message,
  );
  assert.deepEqual(s.inventory.moved_test_files, []);
});

test("a probe whose answer cannot be read gives a Limitation that says so", async (t) => {
  const { s } = await probeRun(t, {
    stdout: marker + "{this is not json\n",
  });

  const l = limitationOf(s, "test_files_not_resolved");
  assert.ok(l, JSON.stringify(s.limitations));
  assert.ok(
    l.message.includes("the probe's answer is not readable"),
    l.message,
  );
  assert.deepEqual(s.inventory.moved_test_files, []);
  assert.equal(oneExecution(s, install).status, "completed");
});
