// Seam A with the stand-in docker: a failed install script of a dependency
// (spec gates-only-for-real-defects, X3). The container answers are outputs of
// the real npm 11.17.0 on small invented dependencies, recorded in
// testdata/npm/ with the version of npm in their name: a dependency whose
// build runs node-gyp without Python, without make, a script that needs a C++
// compiler, one whose download fails with EAI_AGAIN or ECONNREFUSED, and one
// that fails for a reason of its own. The folders of the recording machine
// were changed to the ones of the install container (/work, /root/.npm).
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

for (const [name, dependency, tool] of [
  ["dependency-gyp-no-python", "gypdep", "Python"],
  ["dependency-gyp-no-make", "gypdep", "make"],
  ["dependency-no-compiler", "ccdep", "C or C++ compiler"],
] as const) {
  test(`a dependency whose build needs ${tool} that the image does not have makes the install unsupported, with the dependency and the tool named, and no Gate (${name})`, async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [{ match: scripts, exit: 1, ...sample(name) }, probe],
    });

    const s = report(r);
    const e = oneExecution(s, install);
    assert.equal(e.status, "unsupported");
    assert.equal(e.reason_code, "native_build_tools_missing");
    assert.equal(
      reasonOf(r, install),
      `the dependency ${dependency} builds native code during the install, and the Run's image has no ${tool}`,
    );
    assert.equal(e.gate, 0);
    assert.deepEqual(findingsOf(s, install), []);
    assert.equal(r.code, 2, r.stderr);
  });
}

for (const [name, code] of [
  ["dependency-download-eai-again", "EAI_AGAIN"],
  ["dependency-download-econnrefused", "ECONNREFUSED"],
] as const) {
  test(`a dependency whose download fails with ${code} is an infrastructure error, not a Gate`, async (t) => {
    const original = copyProject(t, "clean-mocha");

    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [{ match: scripts, exit: 1, ...sample(name) }, probe],
    });

    const s = report(r);
    const e = oneExecution(s, install);
    assert.equal(e.status, "infrastructure_error");
    assert.equal(e.reason_code, "dependency_download_failed");
    assert.ok(reasonOf(r, install).includes("fetchdep"), reasonOf(r, install));
    assert.ok(reasonOf(r, install).includes(code), reasonOf(r, install));
    assert.equal(e.gate, 0);
    assert.deepEqual(findingsOf(s, install), []);
    assert.equal(r.code, 2, r.stderr);
  });
}

test("a dependency's script that fails for a reason of its own stays the Gate, and the message says that a dependency's script failed and names the dependency", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: scripts,
        exit: 1,
        ...sample("dependency-own-failure"),
      },
      probe,
    ],
  });

  assert.equal(r.code, 1, r.stderr);
  const s = report(r);
  const e = oneExecution(s, install);
  assert.equal(e.status, "completed");
  assert.equal(e.gate, 1);
  const f = findingsOf(s, install)[0];
  assert.equal(f?.rule_id, "lifecycle-script-failed");
  assert.ok(
    f.message.includes(
      "The script `node boom.js` of the dependency baddep failed.",
    ),
    f.message,
  );
  assert.ok(
    JSON.stringify(f.evidence).includes(
      "the checksum of the bundled file does not match",
    ),
    JSON.stringify(f.evidence),
  );
});

test("a dependency's script that prints a fake npm code line cannot change the code npm gave", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      { match: scripts, exit: 1, ...sample("dependency-prints-code-line") },
      probe,
    ],
  });

  // npm's code is 1 and the script's own words stay the script's: this is the
  // Gate, not the infrastructure error that E503 would be.
  assert.equal(r.code, 1, r.stderr);
  const s = report(r);
  const f = findingsOf(s, install)[0];
  assert.equal(f?.rule_id, "lifecycle-script-failed");
  assert.match(f.message, /failed with the npm error 1\./);
});

test("a project preinstall script that prints the node-gyp message or EAI_AGAIN and fails stays the Gate of the project", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const forged = [
    "gyp ERR! stack Error: Could not find any Python installation to use",
    "getaddrinfo EAI_AGAIN github.com",
  ];
  for (const line of forged) {
    const r = await standInRun(t, ["test", original, "--only", install], {
      containers: [
        {
          match: scripts,
          exit: 1,
          stderr: `${line}\n@@JSPF-ROOT-SCRIPT-FAILED@@ preinstall\n`,
        },
        probe,
      ],
    });
    assert.equal(r.code, 1, `${line}\n${r.stderr}`);
    const s = report(r);
    const f = findingsOf(s, install)[0];
    assert.equal(f?.rule_id, "lifecycle-script-failed", line);
    assert.ok(f.message.includes("The script `preinstall` failed."), line);
  }
  // The same through the first step of a container that runs `npm ci` with
  // the script of the project: npm's block names the folder of the project.
  const r = await standInRun(t, ["test", original, "--only", install], {
    containers: [
      {
        match: download,
        exit: 1,
        stderr: [
          "npm error code 1",
          "npm error path /work",
          "npm error command failed",
          "npm error command sh -c node fail.js",
          "npm error gyp ERR! stack Error: Could not find any Python installation to use",
          "npm error getaddrinfo EAI_AGAIN github.com",
          "",
        ].join("\n"),
      },
      probe,
    ],
  });
  assert.equal(r.code, 1, r.stderr);
  const f = findingsOf(report(r), install)[0];
  assert.equal(f?.rule_id, "lifecycle-script-failed");
});

test("the Checks that need the install show the same state and reason as the install, for a missing build tool and for a failed download", async (t) => {
  const original = copyProject(t, "clean-mocha");
  const only = `${install},deps.tree,tests.existing`;

  const tools = await standInRun(t, ["test", original, "--only", only], {
    containers: [
      { match: scripts, exit: 1, ...sample("dependency-gyp-no-python") },
    ],
  });
  const s = report(tools);
  const e = oneExecution(s, install);
  for (const id of ["deps.tree", "tests.existing"]) {
    const d = oneExecution(s, id);
    assert.equal(d.status, "unsupported", id);
    assert.equal(d.reason_code, "native_build_tools_missing", id);
    assert.equal(d.reason, e.reason, id);
  }
  assert.equal(tools.code, 2, tools.stderr);

  const download = await standInRun(t, ["test", original, "--only", only], {
    containers: [
      {
        match: scripts,
        exit: 1,
        ...sample("dependency-download-eai-again"),
      },
    ],
  });
  const d = report(download);
  for (const id of ["deps.tree", "tests.existing"]) {
    const x = oneExecution(d, id);
    assert.equal(x.status, "blocked", id);
    assert.equal(x.reason_code, "dependency_download_failed", id);
    assert.ok(
      (x.reason ?? "").includes("did not complete (infrastructure_error)"),
      x.reason ?? "",
    );
  }
  assert.equal(download.code, 2, download.stderr);
});
