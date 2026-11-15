// Seam A with the stand-in docker: what the unchanged-check of the Original
// covers (spec 22, ticket 10, finding E9). "Unchanged" is more than content:
// the type and all permission bits of every path the Snapshot reads count, and
// so do folders and special files. node_modules/, .git at any depth and the
// report folder are not compared. A folder the tool cannot read at the end of
// the Run gives original_not_verified instead of a claim that nothing changed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// run starts a Run of typed-js-handlers (a project with no dependencies and no
// test runner) and calls change once, right after the Snapshot was taken, as a
// user's editor or a build would while the Run goes on.
async function runWhileChanging(
  t: TestContext,
  original: string,
  change: () => void,
  extra: string[] = [],
): Promise<StandInRun> {
  let changed = false;
  const r = await standInRun(
    t,
    ["test", original, ...extra],
    {},
    {
      onStderrLine: (line) => {
        if (!changed && line.includes(" snapshot taken: ")) {
          changed = true;
          change();
        }
      },
    },
  );
  assert.ok(changed, "the test never changed the Original");
  return r;
}

function limitationCodes(r: StandInRun): string[] {
  return (r.report.limitations as { reason_code: string }[]).map(
    (l) => l.reason_code,
  );
}

function assertChanged(r: StandInRun, paths: string[]): void {
  assert.deepEqual(r.report.source.changed_paths, paths);
  assert.equal(r.report.source.original_unchanged, false);
  assert.ok(limitationCodes(r).includes("original_changed"));
  assert.doesNotMatch(r.stderr, /the Original is unchanged/);
  assert.match(r.stderr, /warning: the Original changed during the Run: /);
}

function assertUnchanged(r: StandInRun): void {
  assert.deepEqual(r.report.source.changed_paths, []);
  assert.equal(r.report.source.original_unchanged, true);
  assert.ok(!limitationCodes(r).includes("original_changed"));
  assert.ok(!limitationCodes(r).includes("original_not_verified"));
  assert.match(r.stderr, /the Original is unchanged\n/);
}

test("a permission bit that changes from 644 to 666 during the Run is reported as original_changed", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  chmodSync(join(original, "package.json"), 0o644);

  const r = await runWhileChanging(t, original, () => {
    chmodSync(join(original, "package.json"), 0o666);
  });

  assert.equal(r.code, 0, r.stderr);
  assertChanged(r, ["package.json"]);
});

test("a folder that is added to the Original during the Run is reported as original_changed", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await runWhileChanging(t, original, () => {
    mkdirSync(join(original, "src", "added-empty"));
  });

  assert.equal(r.code, 0, r.stderr);
  assertChanged(r, ["src/added-empty"]);
});

test("an empty folder that is removed from the Original during the Run is reported as original_changed", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  mkdirSync(join(original, "src", "empty"));

  const r = await runWhileChanging(t, original, () => {
    rmSync(join(original, "src", "empty"), { recursive: true });
  });

  assert.equal(r.code, 0, r.stderr);
  assertChanged(r, ["src/empty"]);
});

test("a FIFO that appears in the Original during the Run is reported as original_changed", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await runWhileChanging(t, original, () => {
    execFileSync("mkfifo", [join(original, "events.pipe")]);
  });

  assert.equal(r.code, 0, r.stderr);
  assertChanged(r, ["events.pipe"]);
});

test(
  "a FIFO in the Original does not block the Run, and the comparison does not read it",
  { timeout: 120_000 },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    execFileSync("mkfifo", [join(original, "events.pipe")]);

    const r = await standInRun(t, ["test", original]);

    assert.equal(r.code, 0, r.stderr);
    assertUnchanged(r);
    const left = (
      r.report.limitations as { reason_code: string; path: string | null }[]
    ).filter((l) => l.reason_code === "special_file");
    assert.deepEqual(
      left.map((l) => l.path),
      ["events.pipe"],
    );
  },
);

test("a change below node_modules is not reported", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  mkdirSync(join(original, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(original, "node_modules", "dep", "index.js"), "1\n");

  const r = await runWhileChanging(t, original, () => {
    writeFileSync(join(original, "node_modules", "dep", "index.js"), "2\n");
    chmodSync(join(original, "node_modules", "dep", "index.js"), 0o666);
    mkdirSync(join(original, "node_modules", "dep", "new-folder"));
    execFileSync("mkfifo", [join(original, "node_modules", "dep", "p")]);
  });

  assert.equal(r.code, 0, r.stderr);
  assertUnchanged(r);
});

test("a change below a .git folder, at the root and deeper, is not reported", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  for (const dotGit of [".git", join("src", "fixture", ".git")]) {
    mkdirSync(join(original, dotGit, "objects"), { recursive: true });
    writeFileSync(join(original, dotGit, "HEAD"), "ref: refs/heads/main\n");
  }

  const r = await runWhileChanging(t, original, () => {
    for (const dotGit of [".git", join("src", "fixture", ".git")]) {
      writeFileSync(join(original, dotGit, "HEAD"), "ref: refs/heads/other\n");
      chmodSync(join(original, dotGit, "HEAD"), 0o666);
      mkdirSync(join(original, dotGit, "refs"));
    }
  });

  assert.equal(r.code, 0, r.stderr);
  assertUnchanged(r);
});

test("a change in the report folder inside the Original is not reported", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const out = join(original, "ci-report");

  // The tool refuses a report folder that holds something at the start, so
  // the Run itself, or a CI job beside it, fills the folder while the Run goes on.
  const r = await runWhileChanging(
    t,
    original,
    () => {
      mkdirSync(join(out, "sub"), { recursive: true });
      writeFileSync(join(out, "old.txt"), "old\n");
      chmodSync(join(out, "old.txt"), 0o666);
    },
    ["--output-dir", out],
  );

  assert.equal(r.code, 0, r.stderr);
  assertUnchanged(r);
});

test(
  "a folder that cannot be read at the end of the Run gives original_not_verified, not a claim that the Original is unchanged",
  { skip: process.getuid?.() === 0 && "root reads every folder" },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const locked = join(original, "src");

    let r;
    try {
      r = await runWhileChanging(t, original, () => {
        chmodSync(locked, 0o000);
      });
    } finally {
      chmodSync(locked, 0o755);
    }

    assert.equal(r.code, 0, r.stderr);
    assert.ok(limitationCodes(r).includes("original_not_verified"));
    const found = (
      r.report.limitations as {
        reason_code: string;
        message: string;
        path: string | null;
      }[]
    ).filter((l) => l.reason_code === "original_not_verified");
    assert.equal(found.length, 1);
    const [only] = found;
    assert.ok(only);
    assert.equal(only.path, "src");
    assert.match(only.message, /^1 folder\(s\) .* could not be read/);
    assert.equal(r.report.source.original_unchanged, false);
    assert.doesNotMatch(r.stderr, /the Original is unchanged/);
    // Nothing below the folder is called changed: it was not looked at.
    assert.ok(
      !r.report.source.changed_paths.some((p) => p.startsWith("src/")),
      JSON.stringify(r.report.source.changed_paths),
    );
  },
);

test("a Run that meets no change says that the Original is unchanged, folders and all", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  mkdirSync(join(original, "src", "empty"));

  const r = await standInRun(t, ["test", original]);

  assert.equal(r.code, 0, r.stderr);
  assertUnchanged(r);
});
