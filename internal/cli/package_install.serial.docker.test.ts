// Seam A tests of package.install with a real Docker daemon and the public
// npm registry (Go: package_install_docker_test.go). The npm download cache
// volume is shared between Runs, so only the first install of a package is
// slow. The tests that select deps.tree too select it as the Go tests do.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { realDriver } from "../docker/realdocker.testutil.ts";
import {
  assertNothingLeft,
  copyProject,
  type DockerRun,
  realRun,
  treeFingerprint,
} from "./realrun.testutil.ts";
import {
  artifactEndingIn,
  isApplicable,
  onlyExecution,
} from "./reportsel.testutil.ts";

/** Full is the part of report.json these tests read beyond realrun's Report. */
interface Full {
  contexts: { id: string; npm_version: string | null }[];
  checks: {
    check_id: string;
    context_id: string;
    selected: boolean;
    applicability: string;
    status: string;
    outcome: string;
    gate: number;
    reason_code: string | null;
    reason: string | null;
    command: string[];
    tool: { name: string; version: string | null } | null;
    artifact_ids: string[];
  }[];
  artifacts: { id: string; path: string }[];
  findings: {
    check_id: string;
    rule_id: string | null;
    gate: boolean;
    severity: string;
    message: string;
    evidence: { text: string }[];
  }[];
  selection: { prerequisites_run: string[]; effective_checks: string[] };
  summary: { gates: number };
}

const full = (r: DockerRun): Full => r.report as unknown as Full;

function executionsOf(r: DockerRun, check: string): Full["checks"] {
  return full(r).checks.filter(
    (e) => e.check_id === check && e.applicability !== "not_applicable",
  );
}

function oneExecution(r: DockerRun, check: string): Full["checks"][number] {
  return onlyExecution(full(r).checks, check, isApplicable);
}

function artifactOf(
  r: DockerRun,
  e: Full["checks"][number],
  name: string,
): { id: string; path: string } | undefined {
  return artifactEndingIn(full(r).artifacts, e, "/" + name);
}

const install = "package.install";
const both = "package.install,deps.tree";

test("install and deps.tree complete on a clean project", async (t) => {
  // Go: TestInstallAndDepsTreeCompleteOnACleanProject
  const original = copyProject(t, "clean-mocha");
  const before = treeFingerprint(original);

  const r = await realRun(t, ["test", original, "--only", both]);

  assert.equal(r.code, 0, r.stderr);
  const e = oneExecution(r, install);
  assert.equal(e.selected, true);
  assert.equal(e.status, "completed");
  assert.equal(e.outcome, "passed");
  assert.equal(
    e.command.join(" "),
    "npm ci --ignore-scripts --no-audit --no-fund",
  );
  assert.equal(e.tool?.name, "npm");
  assert.ok(e.tool.version?.startsWith("11."), "the npm bundled with Node 24");
  // The npm version is recorded in the Context.
  assert.equal(full(r).contexts[1]?.npm_version, e.tool.version);
  // The npm log is an artifact, saved in the report folder, with no
  // lockfile artifact because the project has its own lockfile.
  const log = artifactOf(r, e, "npm-install.log");
  assert.ok(log, JSON.stringify(full(r).artifacts));
  const data = readFileSync(join(r.reportDir, log.path), "utf8");
  assert.ok(
    data.includes("npm ci --ignore-scripts --no-audit --no-fund"),
    data,
  );
  assert.ok(data.includes("registry.npmjs.org"), data);
  assert.equal(artifactOf(r, e, "package-lock.json"), undefined);

  const tree = oneExecution(r, "deps.tree");
  assert.equal(tree.status, "completed");
  assert.equal(tree.outcome, "passed");
  assert.equal(tree.command.join(" "), "npm ls --all --json");
  assert.deepEqual(r.report.findings, []);
  assert.deepEqual(
    full(r).selection.prerequisites_run.filter(
      (id) => id !== "security.secrets",
    ),
    [],
  );

  // node_modules never leaves the run volume: not in the Original, not in
  // the report folder.
  assert.equal(treeFingerprint(original), before, "the Original changed");
  const walk = (p: string): void => {
    for (const d of readdirSync(p, { withFileTypes: true })) {
      assert.notEqual(
        d.name,
        "node_modules",
        `node_modules in the report folder: ${p}`,
      );
      if (d.isDirectory()) walk(join(p, d.name));
    }
  };
  walk(r.reportDir);
  assertNothingLeft(r);
});

test("the npm cache volume carries the cache label and survives the Run", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await realRun(t, ["test", original, "--only", install]);

  assert.equal(r.code, 0, r.stderr);
  const labels = JSON.parse(
    execFileSync(
      "docker",
      ["volume", "inspect", "--format", "{{json .Labels}}", "jspf-cache-npm"],
      { encoding: "utf8" },
    ),
  ) as Record<string, string>;
  assert.equal(labels["js-prueffactory.cache"], "npm");
  assert.equal(
    labels["js-prueffactory.run-id"],
    undefined,
    "the cache volume must not carry a run label",
  );
  assertNothingLeft(r);
});

test("without a lockfile npm install runs and the lockfile is saved as an artifact", async (t) => {
  const original = copyProject(t, "no-lockfile");

  const r = await realRun(t, ["test", original, "--only", install]);

  assert.equal(r.code, 0, r.stderr);
  const e = oneExecution(r, install);
  assert.equal(e.status, "completed");
  assert.equal(
    e.command.join(" "),
    "npm install --ignore-scripts --no-audit --no-fund",
  );
  const lock = artifactOf(r, e, "package-lock.json");
  assert.ok(lock, JSON.stringify(full(r).artifacts));
  const parsed = JSON.parse(
    readFileSync(join(r.reportDir, lock.path), "utf8"),
  ) as { lockfileVersion: number; packages: Record<string, unknown> };
  assert.ok(parsed.lockfileVersion >= 2);
  assert.ok(parsed.packages["node_modules/mocha"] !== undefined);
  assert.equal(
    existsSync(join(original, "package-lock.json")),
    false,
    "npm install wrote a lockfile into the Original",
  );
  assertNothingLeft(r);
});

test("a lockfile mismatch gets the install Gate and deps.tree is blocked as the project's fault", async (t) => {
  // Go: TestALockfileMismatchGetsTheInstallGateAndDepsTreeIsBlockedAsTheProjectsFault
  const original = copyProject(t, "lockfile-mismatch");

  const r = await realRun(t, ["test", original, "--only", both]);

  assert.equal(r.code, 1, r.stderr);
  const e = oneExecution(r, install);
  assert.equal(e.status, "completed");
  assert.equal(e.outcome, "failed");
  assert.equal(e.gate, 1);
  const findings = full(r).findings.filter((f) => f.check_id === install);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.gate, true);
  assert.equal(findings[0].rule_id, "lockfile-out-of-sync");
  const text = findings[0].evidence[0]?.text ?? "";
  assert.ok(text.includes("left-pad@1.3.0"), text);
  assert.ok(!text.includes("Usage:"), text);
  assert.ok(
    artifactOf(r, e, "npm-install.log"),
    "a failed install still saves the npm log",
  );
  const tree = oneExecution(r, "deps.tree");
  assert.equal(tree.status, "blocked");
  assert.equal(tree.reason_code, "prerequisite_failed_project");
  assert.equal(tree.gate, 0);
  assertNothingLeft(r);
});

test("every package installs in its own container and folder", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const sub = join(original, "tools", "extra");
  mkdirSync(sub, { recursive: true });
  writeFileSync(
    join(sub, "package.json"),
    `{"name":"extra","version":"1.0.0","private":true,"dependencies":{"left-pad":"1.3.0"}}`,
  );

  const r = await realRun(t, ["test", original, "--only", install]);

  assert.equal(r.code, 0, r.stderr);
  const installs = executionsOf(r, install);
  assert.equal(installs.length, 2);
  const commands = new Map<string, string>();
  for (const e of installs) {
    assert.equal(e.status, "completed", e.context_id);
    commands.set(e.context_id, e.command.join(" "));
  }
  assert.equal(
    commands.get("C-0002"),
    "npm ci --ignore-scripts --no-audit --no-fund",
  );
  assert.equal(
    commands.get("C-0003"),
    "npm install --ignore-scripts --no-audit --no-fund",
  );
  for (const c of full(r).contexts.slice(1)) {
    assert.notEqual(c.npm_version, null, `context ${c.id} has no npm version`);
  }
  assertNothingLeft(r);
});

test("a failing lifecycle script is the project's fault and a Gate", async (t) => {
  const original = copyProject(t, "failing-install-script");

  const r = await realRun(t, ["test", original, "--only", install]);

  assert.equal(r.code, 1, r.stderr);
  const findings = full(r).findings.filter((f) => f.check_id === install);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.gate, true);
  assert.equal(findings[0].rule_id, "lifecycle-script-failed");
  // X3: the message names the script that failed. npm writes no error block
  // for a root script, so the second step names the event itself.
  assert.ok(
    findings[0].message.includes("The script `preinstall` failed."),
    findings[0].message,
  );
  const text = findings[0].evidence[0]?.text ?? "";
  // The failing `preinstall` of the root package runs in the second step:
  // npm names the script or says that the command failed, and the log of
  // that step has the script's own words.
  assert.match(text, /preinstall|command failed|code 3/, text);
  const e = oneExecution(r, install);
  const log = artifactOf(r, e, "npm-install-scripts.log");
  assert.ok(log, JSON.stringify(full(r).artifacts));
  assert.ok(
    readFileSync(join(r.reportDir, log.path), "utf8").includes(
      "preinstall: this script always fails",
    ),
  );
  assertNothingLeft(r);
});

test("a failing download still gives the status it gave before, and no lifecycle script runs", async (t) => {
  const original = copyProject(t, "clean-mocha");
  // A version of a package the registry does not have.
  writeFileSync(
    join(original, "package.json"),
    readFileSync(join(original, "package.json"), "utf8").replace(
      /"mocha": "[^"]+"/,
      '"mocha": "99.99.99"',
    ),
  );
  rmSync(join(original, "package-lock.json"));

  const r = await realRun(t, ["test", original, "--only", install]);

  const e = oneExecution(r, install);
  // npm install without a lockfile cannot resolve the version: the project's
  // fault, as before the install had two steps.
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  assert.equal(
    full(r).findings.find((f) => f.check_id === install)?.rule_id,
    "version-not-found",
  );
  assert.equal(artifactOf(r, e, "npm-install-scripts.log"), undefined);
  assertNothingLeft(r);
});

/** between are the lines between two markers of the install log. */
function between(log: string, begin: string, end: string): string[] {
  const from = log.indexOf(begin + "\n");
  const to = log.indexOf(end + "\n");
  assert.ok(from >= 0 && to > from, `no ${begin} in the log:\n${log}`);
  return log
    .slice(from + begin.length + 1, to)
    .split("\n")
    .filter((l) => l !== "");
}

test("the lifecycle scripts run in the order npm gives them, in a container that mounts the Working copy and no cache", async (t) => {
  // Spec secrets-and-containment 21 (X13). The scripts of the project try to
  // write into every place a shared npm cache could be, and print the mounts
  // of their own container.
  const original = copyProject(t, "install-script-containment");

  const r = await realRun(t, ["test", original, "--only", install]);

  assert.equal(r.code, 0, r.stderr);
  const e = oneExecution(r, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 0);
  const log = artifactOf(r, e, "npm-install-scripts.log");
  assert.ok(log, JSON.stringify(full(r).artifacts));
  const text = readFileSync(join(r.reportDir, log.path), "utf8");
  assert.deepEqual(between(text, "SCRIPT-ORDER-BEGIN", "SCRIPT-ORDER-END"), [
    "preinstall",
    "install",
    "postinstall",
    "prepare",
    "postprepare",
  ]);
  // The container's own mount table: the Working copy, the system folders
  // Docker adds, and no volume of a cache or of the toolset.
  const mounts = between(text, "MOUNTS-BEGIN", "MOUNTS-END");
  assert.ok(
    mounts.some((l) => l.includes(" /work ")),
    mounts.join("\n"),
  );
  for (const l of mounts) {
    assert.ok(!/jspf-(cache|toolset)-/.test(l), l);
    assert.ok(!l.includes(" /npm-cache "), l);
  }
  assertNothingLeft(r);
});

test("what a lifecycle script writes toward the npm cache does not reach the shared cache volume", async (t) => {
  // Spec secrets-and-containment 21 (X13): the scripts of this project write
  // a file into /npm-cache, into npm's cache setting and into ~/.npm. A Run
  // of another project installs from the shared volume, so none may arrive
  // there. The marker files are what the scripts leave; a real attack would
  // plant a cache entry for a package URL.
  const original = copyProject(t, "install-script-containment");

  const r = await realRun(t, ["test", original, "--only", install]);

  assert.equal(r.code, 0, r.stderr);
  const { image } = await realDriver(t, "cachecheck");
  const listing = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--volume",
      "jspf-cache-npm:/c:ro",
      image,
      "sh",
      "-c",
      "find /c -name 'planted-by-*'",
    ],
    { encoding: "utf8" },
  );
  assert.equal(listing.trim(), "", "a lifecycle script wrote into the cache");
  assertNothingLeft(r);
});

for (const [lockfile, content, want] of [
  [
    "pnpm-lock.yaml",
    "lockfileVersion: '9.0'\n",
    "the package uses pnpm (pnpm-lock.yaml), and js-prueffactory supports only npm",
  ],
  [
    "yarn.lock",
    "# yarn lockfile v1\n",
    "the package uses yarn (yarn.lock), and js-prueffactory supports only npm",
  ],
] as const) {
  test(`a project with ${lockfile} is unsupported for install and deps.tree with the reason`, async (t) => {
    const original = copyProject(t, "clean-mocha");
    // The project moved to another package manager: its lockfile replaced
    // package-lock.json.
    rmSync(join(original, "package-lock.json"));
    writeFileSync(join(original, lockfile), content);

    const r = await realRun(t, ["test", original, "--only", both]);

    assert.equal(r.code, 2, r.stderr);
    for (const id of [install, "deps.tree"]) {
      const e = oneExecution(r, id);
      assert.equal(e.status, "unsupported", id);
      assert.equal(e.reason_code, "package_manager_unsupported", id);
      assert.ok(e.reason?.includes(want), e.reason ?? "");
    }
    assertNothingLeft(r);
  });
}

test("only deps.tree runs the install as a prerequisite without its Findings", async (t) => {
  // Go: TestOnlyDepsTreeRunsTheInstallAsAPrerequisiteWithoutItsFindings
  const original = copyProject(t, "clean-mocha");

  const r = await realRun(t, ["test", original, "--only", "deps.tree"]);

  assert.equal(r.code, 0, r.stderr);
  const e = oneExecution(r, install);
  assert.equal(e.selected, false, "an unselected prerequisite");
  assert.equal(e.status, "completed");
  assert.deepEqual(
    full(r).selection.prerequisites_run.filter(
      (id) => id !== "security.secrets",
    ),
    [install],
  );
  assert.deepEqual(full(r).selection.effective_checks, ["deps.tree"]);
  const tree = oneExecution(r, "deps.tree");
  assert.equal(tree.selected, true);
  assert.equal(tree.status, "completed");
  assertNothingLeft(r);
});

test("a failed prerequisite that was not selected fires no Gate but blocks its dependent", async (t) => {
  // Go: TestAFailedPrerequisiteThatWasNotSelectedFiresNoGateButBlocksItsDependent
  const original = copyProject(t, "lockfile-mismatch");

  const r = await realRun(t, ["test", original, "--only", "deps.tree"]);

  // Only deps.tree is selected. It is blocked, which is exit 2. The install
  // is not selected, so its Gate does not fire.
  assert.equal(r.code, 2, r.stderr);
  assert.deepEqual(r.report.findings, []);
  assert.equal(full(r).summary.gates, 0);
  const e = oneExecution(r, install);
  assert.equal(e.selected, false);
  assert.equal(e.gate, 0);
  assert.ok(e.outcome !== "passed" && e.outcome !== "failed", e.outcome);
  assert.equal(
    e.reason_code,
    "prerequisite_failed_project",
    "package.install must say that the project made it fail",
  );
  const tree = oneExecution(r, "deps.tree");
  assert.equal(tree.status, "blocked");
  assert.equal(tree.reason_code, "prerequisite_failed_project");
  assertNothingLeft(r);
});

test("deps.tree turns an extraneous package into a warning", async (t) => {
  // Go: TestDepsTreeTurnsAnExtraneousPackageIntoAWarning
  const original = copyProject(t, "install-script-stray");

  const r = await realRun(t, ["test", original, "--only", both]);

  assert.equal(
    r.code,
    0,
    `a deps.tree problem is a warning and no Gate\n${r.stderr}`,
  );
  const e = oneExecution(r, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 0);
  const tree = oneExecution(r, "deps.tree");
  assert.equal(tree.status, "completed");
  assert.equal(tree.outcome, "observations_only");
  assert.equal(tree.gate, 0);
  const findings = full(r).findings.filter((f) => f.check_id === "deps.tree");
  assert.equal(findings.length, 1, JSON.stringify(findings));
  const [f] = findings;
  assert.ok(f);
  assert.equal(f.rule_id, "deps-extraneous");
  assert.equal(f.severity, "warning");
  assert.equal(f.gate, false);
  assert.ok(f.message.includes("stray@1.0.0"), f.message);
  assert.ok(!f.message.includes("/work"), f.message);
  assertNothingLeft(r);
});
