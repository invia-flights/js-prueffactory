// Seam A with the stand-in docker: the two steps of the install (spec 21,
// X13). npm downloads with the shared npm cache and runs no project code; the
// lifecycle scripts run in a container that has no shared volume. Each test
// states the answers of the containers and asserts on the Report and on the
// containers the Run created. package_install.serial.docker.test.ts keeps the
// real npm.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import {
  artifactOf,
  findingsOf,
  type Full,
  oneExecution,
} from "./suites.testutil.ts";

const install = "package.install";

// report is report.json of the Run.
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

// createCalls are the `docker create` calls of the Run, as argument lists.
function createCalls(r: StandInRun): string[][] {
  return r.docker.calls().filter((c) => c[0] === "create");
}

// volumesOf are the `--volume` arguments of one `docker create` call.
function volumesOf(create: readonly string[]): string[] {
  return create.filter((_, i) => create[i - 1] === "--volume");
}

// writableShared are the shared volumes (the caches and the toolset) that a
// container mounts without `:ro`.
function writableShared(create: readonly string[]): string[] {
  return volumesOf(create).filter(
    (v) => /^jspf-(cache|toolset)-/.test(v) && !v.endsWith(":ro"),
  );
}

// mochaProbeAnswer is what the probe of the suite's test files answers; the
// install ends with that probe.
const mochaProbeAnswer =
  '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n';

const probe = { match: { cmd: "mocha-probe.js" }, stdout: mochaProbeAnswer };

test("project code never runs in a container with a shared volume mounted writable: npm downloads in one container, and the lifecycle scripts run in another without the cache", async (t) => {
  const original = copyProject(t, "install-script-stray");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: { cmd: "npm ci" }, stdout: "added 0 packages\n" },
      probe,
    ],
  });

  assert.equal(r.code, 0, r.stderr);
  const creates = createCalls(r);
  const download = creates.filter((c) => c.includes("--ignore-scripts"));
  assert.equal(download.length, 1, JSON.stringify(creates));
  const downloadLine = (download[0] ?? []).join(" ");
  assert.ok(downloadLine.includes(" npm ci --ignore-scripts "), downloadLine);
  // The download is the only container with a writable shared volume.
  assert.deepEqual(writableShared(download[0] ?? []), [
    "jspf-cache-npm:/npm-cache",
  ]);
  for (const c of creates.filter((c) => c !== download[0])) {
    assert.deepEqual(writableShared(c), [], c.join(" "));
  }
  // The scripts run after the download, in a container of their own that
  // mounts the Working copy and nothing else.
  const names = containerNames(r);
  const ctx = oneExecution(report(r), install).context_id.toLowerCase();
  assert.ok(names.includes(`install-${ctx}`), names.join(" "));
  assert.ok(
    names.indexOf(`scripts-${ctx}`) > names.indexOf(`install-${ctx}`),
    names.join(" "),
  );
  const scripts = creates.find((c) =>
    c.some((a) => a.startsWith("jspf-") && a.endsWith(`-scripts-${ctx}`)),
  );
  assert.ok(scripts, JSON.stringify(creates));
  const scriptsLine = scripts.join(" ");
  assert.ok(scriptsLine.includes("npm rebuild"), scriptsLine);
  const mounted = volumesOf(scripts);
  assert.equal(mounted.length, 1, mounted.join(" "));
  assert.ok(mounted[0]?.endsWith(":/work"), mounted.join(" "));
  assert.ok(
    !scriptsLine.includes("npm_config_cache"),
    "the scripts get no cache setting",
  );
  r.docker.assertNothingLeft();
});

test("a lifecycle script that fails gives the install Gate, with npm's error lines as evidence and a log of its own", async (t) => {
  const original = copyProject(t, "failing-install-script");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: { name: "scripts-c-0002" },
        exit: 3,
        stderr:
          "preinstall: this script always fails\nnpm error code 3\nnpm error Lifecycle script `preinstall` failed\n",
      },
      probe,
    ],
  });

  assert.equal(r.code, 1, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  const fs = findingsOf(s, install);
  assert.equal(fs.length, 1);
  assert.equal(fs[0]?.rule_id, "lifecycle-script-failed");
  assert.equal(fs[0].gate, true);
  assert.ok(
    JSON.stringify(fs[0].evidence).includes("Lifecycle script `preinstall`"),
    JSON.stringify(fs[0].evidence),
  );
  assert.match(
    fs[0].message,
    /^The lifecycle scripts of the install .* failed/,
  );
  // Both steps leave their log.
  assert.ok(artifactOf(s, e, "npm-install.log"));
  const log = artifactOf(s, e, "npm-install-scripts.log");
  assert.ok(log, JSON.stringify(s.artifacts));
  assert.match(
    readFileSync(join(r.reportDir, log.path), "utf8"),
    /exit code: 3\n[\s\S]*this script always fails/,
  );
  r.docker.assertNothingLeft();
});

test("a lifecycle script that fails without an npm error code is still the project's fault", async (t) => {
  const original = copyProject(t, "failing-install-script");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: { name: "scripts-c-0002" },
        exit: 1,
        stderr: "Error: boom\n    at postinstall.js:1\n",
      },
      probe,
    ],
  });

  assert.equal(r.code, 1, r.stderr);
  const fs = findingsOf(report(r), install);
  assert.equal(fs.length, 1);
  assert.equal(fs[0]?.rule_id, "lifecycle-script-failed");
  assert.ok(
    JSON.stringify(fs[0].evidence).includes("Error: boom"),
    JSON.stringify(fs[0].evidence),
  );
});

test("a lifecycle step that runs out of memory is a problem of the Run and no Gate", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: { name: "scripts-c-0002" }, exit: 137, oomKilled: true },
      probe,
    ],
  });

  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "infrastructure_error");
  assert.equal(e.reason_code, "install_out_of_memory");
  assert.equal(e.gate, 0);
  assert.deepEqual(findingsOf(s, install), []);
});

test("a download that fails gives the status it gave before, and no lifecycle script runs", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: { cmd: "npm ci" },
        exit: 1,
        stderr:
          "npm error code ENOTFOUND\nnpm error network request to https://registry.example.com/mocha failed\n",
      },
      probe,
    ],
  });

  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "infrastructure_error");
  assert.equal(e.reason_code, "registry_unreachable");
  assert.equal(e.gate, 0);
  assert.doesNotMatch(containerNames(r).join(" "), /scripts-/);
  assert.equal(artifactOf(s, e, "npm-install-scripts.log"), undefined);
  r.docker.assertNothingLeft();
});
