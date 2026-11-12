// Seam A with the stand-in docker: the install step of a Run, without a Docker
// daemon (spec 23, X15). Each test states the answer of the install container
// and asserts on the Report. package_install.serial.docker.test.ts keeps the
// real npm.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import {
  artifactOf,
  findingsOf,
  type Full,
  limitationOf,
  oneExecution,
} from "./suites.testutil.ts";

const install = "package.install";

// report is report.json of the Run with every field these tests read.
function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

// containerNames are the names the Run gave its containers, without the
// run-specific prefix.
function containerNames(r: StandInRun): string[] {
  const prefix = `jspf-${r.runID}-`;
  return r.docker
    .created()
    .containers.map((n) => (n.startsWith(prefix) ? n.slice(prefix.length) : n));
}

// folderBytes is the size of every file under a folder.
function folderBytes(dir: string): number {
  let sum = 0;
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = join(d.parentPath, d.name);
    sum += d.isDirectory() ? folderBytes(p) : statSync(p).size;
  }
  return sum;
}

// mochaProbeAnswer is what the probe of the suite's test files answers. The
// install ends with that probe, so a test of the install alone answers it, or
// the Report would carry a Limitation about it.
const mochaProbeAnswer =
  '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n';

test("an install that succeeds shows its command and result, and the Checks that need the packages run", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", `${install},deps.tree`],
    {
      containers: [
        { match: { cmd: "npm --version" }, stdout: "11.6.2\n" },
        {
          match: { cmd: "npm ci" },
          stdout: "added 1 package in 2s\n",
          stderr: "npm http fetch GET 200 https://registry.example.com/mocha\n",
        },
        { match: { cmd: "mocha-probe.js" }, stdout: mochaProbeAnswer },
      ],
    },
  );

  assert.equal(r.code, 0, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.equal(e.outcome, "passed");
  assert.deepEqual(e.command, [
    "npm",
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
  assert.deepEqual(e.tool, { name: "npm", version: "11.6.2", exit_code: 0 });
  // The npm version is in the Context, and the log shows the command, the
  // exit code and both streams.
  const context = s.contexts.find((c) => c.id === e.context_id) as
    ((typeof s.contexts)[number] & { npm_version: string | null }) | undefined;
  assert.equal(context?.npm_version, "11.6.2");
  const log = artifactOf(s, e, "npm-install.log");
  assert.ok(log, JSON.stringify(s.artifacts));
  const text = readFileSync(join(r.reportDir, log.path), "utf8");
  assert.match(
    text,
    /^\$ npm ci --ignore-scripts --no-audit --no-fund\nexit code: 0\n/,
  );
  assert.ok(text.includes("GET 200 https://registry.example.com/mocha"), text);
  assert.ok(text.includes("added 1 package in 2s"), text);
  // A project with its own lockfile gets no lockfile artifact.
  assert.equal(artifactOf(s, e, "package-lock.json"), undefined);

  // deps.tree needs the install, and it ran after it.
  const tree = oneExecution(s, "deps.tree");
  assert.equal(tree.status, "completed");
  assert.equal(tree.outcome, "passed");
  assert.ok(
    containerNames(r).indexOf(`depstree-${e.context_id.toLowerCase()}`) >
      containerNames(r).indexOf(`install-${e.context_id.toLowerCase()}`),
    "deps.tree started before the install",
  );
  assert.deepEqual(s.findings, []);
  assert.equal(limitationOf(s, "test_files_not_resolved"), undefined);
  r.docker.assertNothingLeft();
});

test("an install container without npm gives npm_missing, and what needs the install is blocked", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", `${install},deps.tree,tests.existing`],
    {
      containers: [
        {
          match: { cmd: "npm --version" },
          exit: 127,
          stderr: "OCI runtime exec failed: npm: executable file not found\n",
        },
      ],
    },
  );

  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "npm_missing");
  assert.match(
    e.reason ?? "",
    /`npm --version` exited with 127 in the Node image: .*executable file not found/,
  );
  assert.equal(e.gate, 0);
  assert.deepEqual(e.command, []);
  assert.deepEqual(findingsOf(s, install), []);
  // Each Check that needs the install says why it did not run: the install
  // did not complete, and the Run, not the project, is to blame.
  for (const id of ["deps.tree", "tests.existing"]) {
    const d = oneExecution(s, id);
    assert.equal(d.status, "blocked", id);
    assert.equal(d.reason_code, "prerequisite_failed_run", id);
    assert.match(
      d.reason ?? "",
      /^package\.install did not complete \(tool_error\), so there is nothing to examine: .*npm --version/,
      id,
    );
  }
  // Nothing was installed, and no Suite container started.
  const names = containerNames(r).join(" ");
  assert.doesNotMatch(names, /install-|tests-|depstree-/);
  assert.equal(r.code, 2);
  r.docker.assertNothingLeft();
});

test("an install that ends without a lockfile where one is expected carries lockfile_not_produced", async (t) => {
  const original = copyProject(t, "no-lockfile");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: { cmd: "cat /work/package-lock.json" },
        exit: 1,
        stderr: "cat: /work/package-lock.json: No such file or directory\n",
      },
      { match: { cmd: "mocha-probe.js" }, stdout: mochaProbeAnswer },
    ],
  });

  assert.equal(r.code, 0, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.deepEqual(e.command, [
    "npm",
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
  const l = limitationOf(s, "lockfile_not_produced");
  assert.ok(l, JSON.stringify(s.limitations));
  assert.equal(l.check_id, install);
  assert.equal(l.path, "package.json");
  assert.match(l.message, /did not write a package-lock\.json/);
  // There is no lockfile to save, so there is no artifact of one.
  assert.equal(artifactOf(s, e, "package-lock.json"), undefined);
  assert.ok(artifactOf(s, e, "npm-install.log"));
  r.docker.assertNothingLeft();
});

test("an install without a lockfile that wrote one saves it as an artifact and has no Limitation", async (t) => {
  const original = copyProject(t, "no-lockfile");
  const lock = '{"name":"no-lockfile","lockfileVersion":3,"packages":{}}\n';

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: { cmd: "cat /work/package-lock.json" }, stdout: lock },
      { match: { cmd: "mocha-probe.js" }, stdout: mochaProbeAnswer },
    ],
  });

  assert.equal(r.code, 0, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  const a = artifactOf(s, e, "package-lock.json");
  assert.ok(a, JSON.stringify(s.artifacts));
  assert.equal(readFileSync(join(r.reportDir, a.path), "utf8"), lock);
  assert.equal(limitationOf(s, "lockfile_not_produced"), undefined);
});

test("an install that fails with a log over 4 MiB keeps the end of the log, says that it was cut, and the Report does not hold the rest", async (t) => {
  const original = copyProject(t, "clean-mocha");
  // 4 MiB and a little more, with the error where npm prints it: at the end.
  const padding = "npm http fetch GET 200 https://registry.example.com/x\n";
  const noise = padding.repeat(Math.ceil(((4 << 20) + 65536) / padding.length));
  const error =
    "npm error code E404\nnpm error 404 Not Found - GET https://registry.example.com/zzz\n";

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: { cmd: "npm ci" }, exit: 1, stderr: noise + error },
      { match: { cmd: "mocha-probe.js" }, stdout: mochaProbeAnswer },
    ],
  });

  // The project's own files make npm fail: one Gate Finding.
  assert.equal(r.code, 1, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  assert.deepEqual(e.tool, { name: "npm", version: "10.9.2", exit_code: 1 });
  const fs = findingsOf(s, install);
  assert.equal(fs.length, 1);
  assert.equal(fs[0]?.rule_id, "version-not-found");
  assert.match(fs[0].message, /failed with the npm error E404/);

  // The log is cut and says so, in the Report and in the file.
  const a = s.artifacts.find((x) => x.path.endsWith("/npm-install.log")) as
    | (Full["artifacts"][number] & { truncated: boolean; size: number })
    | undefined;
  assert.ok(a, JSON.stringify(s.artifacts));
  assert.equal(a.truncated, true);
  const log = readFileSync(join(r.reportDir, a.path), "utf8");
  assert.ok(
    log.startsWith("[the start of this log was cut; the last 4 MiB follow]\n"),
  );
  assert.ok(
    log.endsWith(error + "\n--- stdout ---\n"),
    "the end of the log, with the error, is kept",
  );
  assert.ok(!log.startsWith("$ npm ci"), "the command line was cut off");
  assert.ok(a.size <= (4 << 20) + 100, `the log has ${String(a.size)} bytes`);
  assert.equal(Buffer.byteLength(log), a.size);

  // The rest of the Report is small: the log is the only large file, and the
  // Finding's Evidence holds the error lines, not the log.
  assert.ok(Buffer.byteLength(JSON.stringify(fs[0].evidence)) < 2000);
  assert.ok(
    folderBytes(r.reportDir) < (4 << 20) + (1 << 20),
    "the report folder holds more than the cut log and the Report",
  );
  r.docker.assertNothingLeft();
});
