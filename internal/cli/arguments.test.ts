import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { call, project, tempDir } from "./cli.testutil.ts";
import { copyProject, treeFingerprint } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// Seam A: arguments and folders that cannot work are usage errors in the
// first second. Without Docker on the PATH, a call that is accepted goes on to
// the Docker lookup and fails there with "docker CLI", so the message tells an
// accepted call from a refused one.

// accepted is the environment of a call that no rule refuses.
function accepted(t: Parameters<typeof tempDir>[0]): Record<string, string> {
  return { PATH: tempDir(t), XDG_STATE_HOME: tempDir(t) };
}

function assertUsageError(
  r: { code: number; stdout: string; stderr: string },
  want: RegExp,
): void {
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stdout, "");
  // The progress lines before the error carry a time stamp; the error is the
  // lines the tool wrote under its own name.
  const own = r.stderr
    .split("\n")
    .filter((l) => l.startsWith("js-prueffactory:"))
    .map((l) => `${l}\n`)
    .join("");
  assert.match(own, want);
  assert.ok(!r.stderr.includes("docker CLI"), r.stderr);
}

describe("an empty argument", () => {
  for (const command of ["test", "benchmark", "list-checks"]) {
    test(`${command} "" is a usage error, not the current folder`, async (t) => {
      const r = await call(accepted(t), command, "");
      assertUsageError(r, /^js-prueffactory: the project path is empty\n$/);
    });
  }

  test(`--output-dir "" is a usage error, not the default folder`, async (t) => {
    const dir = project(t);
    for (const args of [["--output-dir", ""], ["--output-dir="]]) {
      const r = await call(accepted(t), "test", dir, ...args);
      assertUsageError(r, /^js-prueffactory: --output-dir is empty;/);
    }
  });
});

describe("a flag given twice", () => {
  const twice: [string, string[]][] = [
    ["--format", ["--format", "json", "--format=markdown"]],
    ["--format", ["--format", "json", "--format", "json"]],
    ["--output-dir", ["--output-dir", "one", "--output-dir", "two"]],
    ["--budget", ["--budget", "30m", "--budget", "45m"]],
  ];
  for (const [flag, flags] of twice) {
    test(`${flags.join(" ")} is a usage error that names ${flag}`, async (t) => {
      const dir = project(t);
      const r = await call(accepted(t), "test", dir, ...flags);
      assertUsageError(
        r,
        new RegExp(`^js-prueffactory: ${flag} was given more than once\\n$`),
      );
    });
  }

  test("benchmark and list-checks refuse --format twice as well", async (t) => {
    const dir = project(t);
    for (const command of ["benchmark", "list-checks"]) {
      const r = await call(
        accepted(t),
        command,
        dir,
        "--format",
        "json",
        "--format",
        "markdown",
      );
      assertUsageError(r, /--format was given more than once/);
    }
  });

  test("--only and --exclude stay repeatable", async (t) => {
    const dir = project(t);
    const r = await call(
      accepted(t),
      "test",
      dir,
      "--only",
      "syntax.parse",
      "--only",
      "security.secrets",
      "--exclude",
      "lint.correctness",
      "--exclude",
      "quality.size",
    );
    assert.equal(r.code, 3);
    assert.ok(r.stderr.includes("docker CLI"), r.stderr);
  });
});

describe("--", () => {
  test("test -- --odd-name reads --odd-name as the path", async (t) => {
    const r = await call(accepted(t), "test", "--", "--odd-name");
    assertUsageError(r, /^js-prueffactory: "--odd-name" is not a directory/);
  });

  test("every argument after -- is positional, flag-like ones included", async (t) => {
    const dir = project(t);
    for (const after of ["--output-dir", "--format=xml", "-fast", "--only"]) {
      const r = await call(accepted(t), "test", dir, "--", after);
      assertUsageError(
        r,
        /^js-prueffactory: test takes exactly one project path, got 2\n$/,
      );
    }
    const first = await call(accepted(t), "test", "--", dir, "--bogus");
    assertUsageError(first, /takes exactly one project path, got 2/);
  });

  test("flags before -- are still flags", async (t) => {
    const dir = project(t);
    const r = await call(accepted(t), "test", "--format", "xml", "--", dir);
    assertUsageError(r, /--format must be json, markdown or json,markdown/);
  });
});

describe("flag errors print the flag with two dashes", () => {
  const cases: [string, string[], RegExp][] = [
    ["unknown", ["--bogus"], /^js-prueffactory: flag provided but not defined: --bogus\n$/],
    ["unknown, one dash", ["-bogus"], /^js-prueffactory: flag provided but not defined: --bogus\n$/],
    ["no value", ["--output-dir"], /^js-prueffactory: flag needs an argument: --output-dir\n$/],
    ["no value, one dash", ["-budget"], /^js-prueffactory: flag needs an argument: --budget\n$/],
    ["bad boolean", ["--fast=maybe"], /^js-prueffactory: invalid boolean value "maybe" for --fast: parse error\n$/],
    ["bad syntax", ["---fast"], /^js-prueffactory: bad flag syntax: ---fast\n$/],
  ]; // prettier-ignore
  for (const [name, flags, want] of cases) {
    test(name, async (t) => {
      const dir = project(t);
      const r = await call(accepted(t), "test", dir, ...flags);
      assertUsageError(r, want);
    });
  }
});

describe("a temporary folder inside the project", () => {
  const text = (tmp: string): RegExp =>
    new RegExp(
      `^js-prueffactory: the temporary folder ${tmp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} lies inside the project; set TMPDIR to a folder outside it\\n$`,
    );

  test("TMPDIR inside the project is a usage error and the project stays as it was", async (t) => {
    const dir = copyProject(t, "typed-js-handlers");
    const tmp = join(dir, "tmp");
    mkdirSync(tmp);
    const before = treeFingerprint(dir);
    const r = await call({ ...accepted(t), TMPDIR: tmp }, "test", dir);
    assertUsageError(r, text(tmp));
    assert.equal(treeFingerprint(dir), before);
  });

  test("TMPDIR that does not exist yet and lies inside the project is refused too", async (t) => {
    const dir = copyProject(t, "typed-js-handlers");
    const tmp = join(dir, "no", "such");
    const before = treeFingerprint(dir);
    const r = await call({ ...accepted(t), TMPDIR: tmp }, "test", dir);
    assertUsageError(r, text(tmp));
    assert.equal(treeFingerprint(dir), before);
    assert.equal(existsSync(join(dir, "no")), false);
  });

  test("TMPDIR that is the project itself is refused", async (t) => {
    const dir = copyProject(t, "typed-js-handlers");
    const r = await call({ ...accepted(t), TMPDIR: dir }, "test", dir);
    assertUsageError(r, text(dir));
  });

  test("TMPDIR that resolves into the project through a symbolic link is refused", async (t) => {
    const dir = copyProject(t, "typed-js-handlers");
    const tmp = join(dir, "tmp");
    mkdirSync(tmp);
    const link = join(tempDir(t), "tmp-link");
    symlinkSync(tmp, link);
    const before = treeFingerprint(dir);
    const r = await call({ ...accepted(t), TMPDIR: link }, "test", dir);
    assertUsageError(r, text(link));
    assert.equal(treeFingerprint(dir), before);
  });

  test("the project reached through a symbolic link is compared by its real place", async (t) => {
    const dir = copyProject(t, "typed-js-handlers");
    const tmp = join(dir, "tmp");
    mkdirSync(tmp);
    const link = join(tempDir(t), "project-link");
    symlinkSync(dir, link);
    const r = await call({ ...accepted(t), TMPDIR: tmp }, "test", link);
    assertUsageError(r, text(tmp));
  });

  test("benchmark refuses it too", async (t) => {
    const dir = copyProject(t, "typed-js-handlers");
    const tmp = join(dir, "tmp");
    mkdirSync(tmp);
    const r = await call({ ...accepted(t), TMPDIR: tmp }, "benchmark", dir);
    assertUsageError(r, text(tmp));
  });

  test("a folder beside the project is fine, and so is a name that only starts like it", async (t) => {
    const parent = tempDir(t);
    const dir = join(parent, "demo");
    mkdirSync(dir);
    for (const tmp of [tempDir(t), join(parent, "demo-tmp")]) {
      mkdirSync(tmp, { recursive: true });
      const r = await call({ ...accepted(t), TMPDIR: tmp }, "test", dir);
      assert.equal(r.code, 3);
      assert.ok(r.stderr.includes("docker CLI"), r.stderr);
    }
  });
});

describe("where the default report folder is", () => {
  const someChecks = ["--only", "syntax.parse"];

  test("a relative XDG_STATE_HOME is ignored with one warning and the folder below the home folder is used", async (t) => {
    const home = tempDir(t);
    const relative = `jspf-relative-state-${String(process.pid)}`;
    const r = await standInRun(
      t,
      ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
      {},
      { env: { XDG_STATE_HOME: relative, HOME: home } },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.ok(
      r.reportDir.startsWith(
        join(home, ".local", "state", "js-prueffactory", "runs") + "/",
      ),
      r.reportDir,
    );
    const warnings = r.stderr
      .split("\n")
      .filter((l) => l.includes("XDG_STATE_HOME"));
    assert.equal(warnings.length, 1, r.stderr);
    assert.ok(
      warnings[0]?.includes(
        `warning: XDG_STATE_HOME "${relative}" is not an absolute path; it is ignored`,
      ),
      warnings[0],
    );
    assert.equal(existsSync(join(process.cwd(), relative)), false);
  });

  test("an absolute XDG_STATE_HOME is used as before, without a warning", async (t) => {
    const state = tempDir(t);
    const r = await standInRun(
      t,
      ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
      {},
      { env: { XDG_STATE_HOME: state, HOME: "" } },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.ok(
      r.reportDir.startsWith(join(state, "js-prueffactory", "runs") + "/"),
      r.reportDir,
    );
    assert.ok(!r.stderr.includes("XDG_STATE_HOME"), r.stderr);
  });

  for (const [name, env] of [
    ["an empty home folder", { XDG_STATE_HOME: "", HOME: "" }],
    ["a relative home folder", { XDG_STATE_HOME: "", HOME: "relative-home" }],
    [
      "a relative state folder and an empty home folder",
      { XDG_STATE_HOME: "rel", HOME: "" },
    ],
  ] as const) {
    test(`${name} without --output-dir is a usage error that asks for --output-dir`, async (t) => {
      const r = await standInRun(
        t,
        ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
        {},
        { env },
      );
      assert.equal(r.code, 3, r.stderr);
      assert.equal(r.stdout, "");
      assert.match(
        r.stderr,
        /cannot find the default report folder: .*; pass --output-dir\n$/,
      );
      assert.equal(r.docker.calls().length, 0);
    });

    test(`${name} with --output-dir goes on`, async (t) => {
      const out = join(tempDir(t), "report");
      const r = await standInRun(
        t,
        [
          "test",
          copyProject(t, "typed-js-handlers"),
          ...someChecks,
          "--output-dir",
          out,
        ],
        {},
        { env },
      );
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.reportDir, out);
    });
  }
});
