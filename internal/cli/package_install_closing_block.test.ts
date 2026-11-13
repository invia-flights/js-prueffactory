// Seam A with the stand-in docker: package.install reads the cause of a failed
// install from npm's closing error block and from nothing a script printed
// (spec gates-only-for-real-defects, X3). The container answers are outputs of
// the real npm, recorded in testdata/npm/ with the version of npm in their
// name: runs of npm 11.17.0 on small invented projects. The recording
// machine's folders are /work and /root/.npm there, as in the install
// container. The scripts of the projects print lines that look like npm's
// error lines. The files named npm-ci-* are `npm ci` with scripts, which the
// tool no longer runs as one step; they are what a container answers when the
// script runs where npm writes its closing block after it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";
import { findingsOf, type Full, oneExecution } from "./suites.testutil.ts";

const install = "package.install";
const npmVersion = "11.17.0";

// sample is a recorded answer of a container: its stderr and its stdout.
function sample(name: string): { stderr: string; stdout: string } {
  const file = (stream: string): string =>
    readFileSync(
      join(
        import.meta.dirname,
        "testdata",
        "npm",
        `${npmVersion}-${name}.${stream}.txt`,
      ),
      "utf8",
    );
  return { stderr: file("stderr"), stdout: file("stdout") };
}

// mochaProbeAnswer is what the probe of the suite's test files answers.
const mochaProbeAnswer =
  '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n';
const probe = { match: { cmd: "mocha-probe.js" }, stdout: mochaProbeAnswer };

// download answers the container of the first step, scripts the second.
const download = { cmd: "npm ci" };
const scripts = { cmd: "npm rebuild" };

function report(r: StandInRun): Full {
  assert.notEqual(r.reportDir, "", `no report folder\n${r.stderr}`);
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
}

// oneGate asserts that the install has one Gate Finding of the rule and the
// Run exits 1, and returns the Finding.
function oneGate(r: StandInRun, rule: string): Full["findings"][number] {
  assert.equal(r.code, 1, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  const fs = findingsOf(s, install);
  assert.equal(fs.length, 1, JSON.stringify(fs));
  assert.equal(fs[0]?.rule_id, rule);
  assert.equal(fs[0].gate, true);
  return fs[0];
}

for (const [name, fakeCode] of [
  ["npm-ci-root-preinstall-prints-e503", "E503"],
  ["npm-ci-root-preinstall-prints-e401", "E401"],
] as const) {
  test(`a failing preinstall script of the project that prints npm error code ${fakeCode} is the Gate lifecycle-script-failed, and names the script`, async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [{ match: download, exit: 1, ...sample(name) }, probe],
    });

    const f = oneGate(r, "lifecycle-script-failed");
    assert.match(f.message, /failed with the npm error 1\./);
    assert.ok(
      f.message.includes("The script `node fail.js` failed."),
      f.message,
    );
    // Not blocked and not an infrastructure error: no reason either.
    const e = oneExecution(report(r), install);
    assert.equal(e.reason_code, null);
    assert.equal(reasonOf(r, install), "");
    r.docker.assertNothingLeft();
  });
}

for (const [name, fakeCode] of [
  ["root-preinstall-prints-e503", "E503"],
  ["root-preinstall-prints-e401", "E401"],
] as const) {
  test(`in the lifecycle step, a failing root preinstall that prints npm error code ${fakeCode} is the Gate, and the message names preinstall`, async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [{ match: scripts, exit: 1, ...sample(name) }, probe],
    });

    const f = oneGate(r, "lifecycle-script-failed");
    assert.ok(f.message.includes("The script `preinstall` failed."), f.message);
    assert.doesNotMatch(f.message, /E503|E401/);
    assert.equal(reasonOf(r, install), "");
    // What the script printed is in the Evidence.
    assert.ok(
      JSON.stringify(f.evidence).includes(
        `${fakeCode} this line was printed by the script of the project`,
      ),
      JSON.stringify(f.evidence),
    );
    r.docker.assertNothingLeft();
  });
}

test("in the lifecycle step, a root postinstall that fails without a word is the Gate, and the message names postinstall", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: scripts, exit: 1, ...sample("root-postinstall-silent") },
      probe,
    ],
  });

  const f = oneGate(r, "lifecycle-script-failed");
  assert.ok(f.message.includes("The script `postinstall` failed."), f.message);
});

test("a script name with Markdown or control characters reaches the message through the shown-text helpers", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const { stderr, stdout } = sample("npm-ci-root-preinstall-prints-e503");
  const hostile =
    "node a.js [click](https://evil.example.invalid) `x`\u001b[31m";

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: download,
        exit: 1,
        stderr: stderr.replace("node fail.js", hostile),
        stdout,
      },
      probe,
    ],
  });

  const f = oneGate(r, "lifecycle-script-failed");
  assert.ok(!f.message.includes("\u001b"), JSON.stringify(f.message));
  assert.ok(!f.message.includes("\n"), f.message);
  // One code span, longer delimiter than the backticks inside, no control
  // character: the link cannot act as one.
  assert.ok(
    f.message.includes(
      "The script ``node a.js [click](https://evil.example.invalid) `x`[31m`` failed.",
    ),
    f.message,
  );
});

for (const [name, fakeCode] of [
  ["registry-503", "E503"],
  ["host-unresolved", "ENOTFOUND"],
] as const) {
  test(`a registry that cannot be reached (${fakeCode}) stays an infrastructure error, and the reason carries the code of npm's closing block`, async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [{ match: download, exit: 1, ...sample(name) }],
    });

    const s = report(r);
    const e = oneExecution(s, install);
    assert.equal(e.status, "infrastructure_error");
    assert.equal(e.reason_code, "registry_unreachable");
    assert.equal(e.gate, 0);
    assert.ok(
      reasonOf(r, install).includes(`(${fakeCode})`),
      reasonOf(r, install),
    );
    assert.deepEqual(findingsOf(s, install), []);
    assert.equal(r.code, 2);
  });
}

test("a line that looks like npm's code line before the closing block decides nothing", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const { stderr, stdout } = sample("registry-503");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: download,
        exit: 1,
        // A script's lines, and a line of another stream, before and after.
        stderr: `npm error code E401\nnpm error 401 Unauthorized\nthe script goes on\n${stderr}`,
        stdout: `${stdout}npm error code E404\nnpm error 404 Not Found\n`,
      },
    ],
  });

  const e = oneExecution(report(r), install);
  assert.equal(e.status, "infrastructure_error");
  assert.equal(e.reason_code, "registry_unreachable");
  assert.ok(reasonOf(r, install).includes("(E503)"), reasonOf(r, install));
});

test("a successful lifecycle step whose script prints a fake npm code line is no failure", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: scripts, ...sample("script-prints-code-line-succeeds") },
      probe,
    ],
  });

  assert.equal(r.code, 0, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 0);
  assert.deepEqual(findingsOf(s, install), []);
});

test("an out-of-memory kill of the install wins over the lines of any sample", async (t) => {
  const original = copyProject(t, "clean-mocha");
  for (const [match, name] of [
    [download, "npm-ci-root-preinstall-prints-e503"],
    [download, "registry-503"],
    [scripts, "root-preinstall-prints-e401"],
  ] as const) {
    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [{ match, exit: 137, oomKilled: true, ...sample(name) }],
    });
    const s = report(r);
    const e = oneExecution(s, install);
    assert.equal(e.status, "infrastructure_error", name);
    assert.equal(e.reason_code, "install_out_of_memory", name);
    assert.deepEqual(findingsOf(s, install), [], name);
  }
});

test("an install output without a closing block of npm keeps its result", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: download, exit: 1, stderr: "Error: something odd happened\n" },
    ],
  });

  const e = oneExecution(report(r), install);
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "npm_failed");
  assert.match(reasonOf(r, install), /no error code/);
});

test("a failed script of a dependency that says nothing about a tool or a connection is the Gate, in either step, and names the dependency", async (t) => {
  const original = copyProject(t, "clean-mocha");
  for (const [match, name] of [
    [download, "npm-ci-dependency-script-fails"],
    [scripts, "dependency-script-fails"],
  ] as const) {
    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [{ match, exit: 2, ...sample(name) }, probe],
    });
    const f = oneGate(r, "lifecycle-script-failed");
    assert.ok(
      f.message.includes(
        "The script `node boom.js` of the dependency baddep failed.",
      ),
      name,
    );
  }
});
