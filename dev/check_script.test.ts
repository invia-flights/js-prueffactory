// `npm run check` is the one command a maintainer runs before a push. The
// tests run the script text of package.json the way npm does, with `sh -c`,
// and a stand-in `npm` on the PATH that records its calls, so that the real
// lint and tests do not run inside a test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";

import { tempDir } from "../internal/testkit/fs.testutil.ts";

const packageJSON = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { scripts: Record<string, string> };

interface Outcome {
  readonly code: number | null;
  /** calls are the arguments of every `npm` call, in order, one string each. */
  readonly calls: readonly string[];
}

// runCheck runs the `check` script; the stand-in npm exits with failCode
// for the call whose arguments are failOn, and with 0 for every other call.
function runCheck(t: TestContext, failOn?: string, failCode = 0): Outcome {
  const dir = tempDir(t);
  const log = join(dir, "calls.log");
  const npm = join(dir, "npm");
  writeFileSync(
    npm,
    [
      "#!/bin/sh",
      'echo "$*" >>"$NPM_LOG"',
      '[ "$*" != "$NPM_FAIL_ON" ] || exit "$NPM_FAIL_CODE"',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(npm, 0o755);
  const r = spawnSync("sh", ["-c", packageJSON.scripts.check ?? "exit 99"], {
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      NPM_LOG: log,
      NPM_FAIL_ON: failOn ?? "no call is called this",
      NPM_FAIL_CODE: String(failCode),
    },
    encoding: "utf8",
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  } catch {
    // No call was made.
  }
  return { code: r.status, calls };
}

const steps = [
  "run lint",
  "run format:check",
  "run typecheck",
  "run knip",
  "test",
];

describe("npm run check", () => {
  test("runs lint, format check, type check, Knip and the fast tests, in this order", (t) => {
    const r = runCheck(t);
    assert.deepEqual(r.calls, steps);
    assert.equal(r.code, 0);
  });

  for (const [i, step] of steps.entries()) {
    test(`stops at a failing "${step}" and returns its exit code`, (t) => {
      const r = runCheck(t, step, 7);
      assert.deepEqual(r.calls, steps.slice(0, i + 1));
      assert.equal(r.code, 7);
    });
  }
});
