import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { standInDocker } from "../testkit/docker.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { filesOf } from "./redact_before_cut.testutil.ts";
import { copyProject, treeFingerprint } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: what a Run says about the Original. The
// README's promise is that a Run never changes the Original and says so when
// the Original changed under it. typed-js-handlers has no dependencies and no
// test runner, so the default scenario is a clean Run.

const commit = "0123456789abcdef0123456789abcdef01234567";

interface Limitation {
  reason_code: string;
  message: string;
  path: string | null;
  check_id: string | null;
}

// limitationsOf are the Report's Limitations with one reason code.
function limitationsOf(r: StandInRun, code: string): Limitation[] {
  return (r.report.limitations as Limitation[]).filter(
    (l) => l.reason_code === code,
  );
}

test("a file of the Original that changes during the Run is reported as original_changed and the exit code stays that of the Checks", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  let changed = false;

  const r = await standInRun(
    t,
    ["test", original],
    // A container waits, as a slow tool would, while the Original changes.
    {
      containers: [
        {
          match: { cmd: "/jspf/syntax-parse.js" },
          delayMs: 300,
          stdout: '{"node_version":"v24.0.0"}\n{"done":true}\n',
        },
      ],
    },
    {
      onStderrLine: (line) => {
        if (!changed && line.includes(" snapshot taken: ")) {
          changed = true;
          writeFileSync(join(original, "package.json"), "{}\n");
        }
      },
    },
  );

  assert.ok(changed, "the test never changed the Original");
  assert.match(
    r.stderr,
    /warning: the Original changed during the Run: package\.json\n/,
  );
  const found = limitationsOf(r, "original_changed");
  assert.equal(found.length, 1);
  assert.equal(
    found[0]?.message,
    "1 path(s) of the Original changed while the Run was in progress; the Checks ran on the Snapshot",
  );
  assert.equal(r.report.source.original_unchanged, false);
  assert.deepEqual(r.report.source.changed_paths, ["package.json"]);
  // The README: a change does not alter the exit code, because the Checks ran
  // on the Snapshot. Every Check completed, so this Run ends with 0.
  assert.deepEqual(
    r.report.checks
      .filter((c) => c.selected && c.applicability === "applicable")
      .filter((c) => c.status !== "completed")
      .map((c) => `${c.check_id} ${c.status} ${c.reason_code ?? ""}`),
    [],
  );
  assert.equal(r.code, 0);
  assert.equal(r.report.run.exit_code, 0);
  assert.equal(limitationsOf(r, "original_not_verified").length, 0);
  r.docker.assertNothingLeft();
});

test("a Run that does not meet a change of the Original says that the Original is unchanged", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const before = treeFingerprint(original);

  const r = await standInRun(t, ["test", original]);

  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /the Original is unchanged\n/);
  assert.equal(r.report.source.original_unchanged, true);
  assert.deepEqual(r.report.source.changed_paths, []);
  assert.equal(limitationsOf(r, "original_changed").length, 0);
  assert.equal(limitationsOf(r, "original_not_verified").length, 0);
  assert.equal(treeFingerprint(original), before, "the Original changed");
});

// The Limitation original_not_verified needs a final hash pass that throws.
// None of the ways a user can make the Original unreadable does that: the
// pass counts every path it cannot read as a path that changed. The branch is
// tested in internal/engine/source.test.ts; this is what the user sees.
test("an Original that is gone at the end of the Run is reported as changed and not as unchanged", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  let gone = false;

  const r = await standInRun(
    t,
    ["test", original],
    {},
    {
      onStderrLine: (line) => {
        if (!gone && line.includes(" discovered ")) {
          gone = true;
          rmSync(original, { recursive: true });
        }
      },
    },
  );

  assert.ok(gone, "the test never removed the Original");
  assert.doesNotMatch(r.stderr, /the Original is unchanged/);
  assert.match(r.stderr, /warning: the Original changed during the Run: /);
  assert.equal(limitationsOf(r, "original_changed").length, 1);
  assert.equal(r.report.source.original_unchanged, false);
  assert.deepEqual(r.report.source.changed_paths, [
    "package-lock.json",
    "package.json",
    "src/handler.js",
  ]);
  r.docker.assertNothingLeft();
});

// gitOriginal is a copy of the project with a .git folder written by hand:
// HEAD names a branch, and head says what the branch holds.
function gitOriginal(
  t: TestContext,
  head: string | null,
  config: string,
): string {
  const original = copyProject(t, "typed-js-handlers");
  const dotGit = join(original, ".git");
  mkdirSync(join(dotGit, "refs", "heads"), { recursive: true });
  writeFileSync(join(dotGit, "HEAD"), "ref: refs/heads/main\n");
  if (head !== null) {
    writeFileSync(join(dotGit, "refs", "heads", "main"), head + "\n");
  }
  writeFileSync(join(dotGit, "config"), config);
  return original;
}

// gitOnPath puts an executable named git behind the stand-in docker on PATH.
// It never runs: the project's configuration is not known to be harmless, so
// the tool does not start it, and the script fails loudly if it does.
function gitOnPath(t: TestContext, standInDir: string): string {
  const bin = tempDir(t);
  const exe = join(bin, "git");
  writeFileSync(exe, "#!/bin/sh\necho git must not run >&2\nexit 99\n");
  chmodSync(exe, 0o755);
  return `${standInDir}:${bin}`;
}

test("a .git folder without a commit gives the Limitation git_state_unreadable and the Run goes on", async (t) => {
  const original = gitOriginal(t, null, "[core]\n\tfilemode = true\n");

  const r = await standInRun(t, ["test", original]);

  assert.equal(r.code, 0, r.stderr);
  assert.match(
    r.stderr,
    /warning: cannot read the git state of the Original: refs\/heads\/main has no commit yet\n/,
  );
  const found = limitationsOf(r, "git_state_unreadable");
  assert.deepEqual(found, [
    {
      reason_code: "git_state_unreadable",
      path: ".git",
      check_id: null,
      message:
        "the Original has a .git entry but no commit could be read from it: refs/heads/main has no commit yet",
    },
  ]);
  assert.equal(r.report.source.git, null);
  assert.equal(limitationsOf(r, "git_dirty_state_not_read").length, 0);
});

test("a repository configuration that is not known to be harmless gives git_dirty_state_not_read and the commit from HEAD", async (t) => {
  const original = gitOriginal(
    t,
    commit,
    "[core]\n\tfsmonitor = /bin/does-not-run\n",
  );
  const docker = standInDocker(t, {});

  const r = await standInRun(
    t,
    ["test", original],
    {},
    { docker, env: { PATH: gitOnPath(t, docker.dir) } },
  );

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.report.source.git, { commit, dirty: "unknown" });
  assert.deepEqual(limitationsOf(r, "git_dirty_state_not_read"), [
    {
      reason_code: "git_dirty_state_not_read",
      path: ".git/config",
      check_id: null,
      message:
        "git was not run on the Original, so it is not known whether the working tree is dirty: the repository configuration config is not known to be harmless (core.fsmonitor)",
    },
  ]);
  assert.equal(limitationsOf(r, "git_state_unreadable").length, 0);
});

// gitThatSaysDirty puts a git on PATH that answers the two calls of the tool:
// the commit, and a status with one changed file. It stands for a repository
// with an uncommitted change.
function gitThatSaysDirty(t: TestContext, standInDir: string): string {
  const bin = tempDir(t);
  const exe = join(bin, "git");
  writeFileSync(
    exe,
    `#!/bin/sh\ncase "$*" in\n*rev-parse*) echo ${commit};;\n*status*) echo " M a.txt";;\nesac\n`,
  );
  chmodSync(exe, 0o755);
  return `${standInDir}:${bin}`;
}

test("a clone made by actions/checkout has its dirty state read, and the token header appears nowhere", async (t) => {
  const token = "sk_prod_0123456789abcdefghij";
  const original = gitOriginal(
    t,
    commit,
    "[core]\n\thooksPath = .husky/_\n[gc]\n\tauto = 0\n" +
      '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic ' +
      token +
      "\n",
  );
  const docker = standInDocker(t, {});

  const r = await standInRun(
    t,
    ["test", original],
    {},
    { docker, env: { PATH: gitThatSaysDirty(t, docker.dir) } },
  );

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.report.source.git, { commit, dirty: "dirty" });
  assert.equal(limitationsOf(r, "git_dirty_state_not_read").length, 0);
  assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token));
  for (const file of filesOf(r.reportDir)) {
    assert.ok(
      !readFileSync(file, "latin1").includes(token),
      `${file} holds the value of http.*.extraheader`,
    );
  }
});

test("a key that names a program is named in the Limitation, and the value of a key before it is not", async (t) => {
  const token = "sk_prod_0123456789abcdefghij";
  const original = gitOriginal(
    t,
    commit,
    '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic ' +
      token +
      "\n[diff]\n\texternal = sh -c true\n",
  );
  const docker = standInDocker(t, {});

  const r = await standInRun(
    t,
    ["test", original],
    {},
    { docker, env: { PATH: gitOnPath(t, docker.dir) } },
  );

  assert.deepEqual(r.report.source.git, { commit, dirty: "unknown" });
  const found = limitationsOf(r, "git_dirty_state_not_read");
  assert.equal(found.length, 1);
  assert.match(found[0]?.message ?? "", /\(diff\.external\)$/);
  assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token));
  for (const file of filesOf(r.reportDir)) {
    assert.ok(!readFileSync(file, "latin1").includes(token), file);
  }
});

test("the Snapshot that cannot get its temporary folder ends the Run with exit 3, the message on stderr and no Report folder", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const out = join(tempDir(t), "report");

  const r = await standInRun(
    t,
    ["test", original, "--output-dir", out],
    {},
    { env: { TMPDIR: join(tempDir(t), "no", "such", "folder") } },
  );

  assert.equal(r.code, 3);
  assert.match(
    r.stderr,
    /js-prueffactory: cannot create the temporary folder for the Snapshot: mkdirtemp .*jspf-.*\*: no such file or directory\n/,
  );
  assert.equal(r.stdout, "");
  assert.equal(existsSync(out), false, "a report folder was made");
  r.docker.assertNothingLeft();
});

test("a copy that fails halfway ends the Run with exit 3, the Snapshot message on stderr, no Report folder and no copy left", async (t) => {
  // The Original sits in folders that nearly fill the longest path the
  // system takes. Its Snapshot lives under a longer TMPDIR, so the copy of the
  // deepest folder goes over the limit: a copy that fails, not a path that
  // cannot be read.
  const limit = process.platform === "darwin" ? 1024 : 4096;
  const original = join(tempDir(t), "o");
  mkdirSync(original);
  let deep = original;
  while (deep.length + 101 < limit - 120) {
    deep = join(deep, "d".repeat(100));
  }
  mkdirSync(deep, { recursive: true });
  const tmp = join(tempDir(t), "t".repeat(200));
  mkdirSync(tmp);
  const out = join(tempDir(t), "report");

  const r = await standInRun(
    t,
    ["test", original, "--output-dir", out],
    {},
    { env: { TMPDIR: tmp } },
  );

  assert.equal(r.code, 3, r.stderr);
  assert.match(
    r.stderr,
    /js-prueffactory: cannot take the Snapshot: mkdir .*: file name too long\n/,
  );
  assert.equal(r.stdout, "");
  assert.equal(existsSync(out), false, "a report folder was made");
  r.docker.assertNothingLeft();
  assert.deepEqual(readdirSync(tmp), [], "the Snapshot copy is left");
});
