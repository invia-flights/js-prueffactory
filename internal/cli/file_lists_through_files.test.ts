import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { writeFiles } from "../testkit/fs.testutil.ts";
import { tempDir } from "./cli.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 15, ticket 16; Q8, L16): no Check puts
// one argument per project file on a command line. modules.cycles,
// types.strictness and lint.typed hand their file lists to the container as a
// file, so the `docker create` line of every Check of a Run has the same
// length for 250 and for 2,500 files and stays far below the limit of a
// command line. The Run on 25,000 files is the test of the helper itself
// (`modules_cycles.toolset.test.ts`, `npm run test:toolset`): a Seam A Run on
// that many files takes minutes.

const testTimeout = 280_000;
const lineLimit = 8 * 1024;

/** project is a package of `n` small files of Source code, no dependencies. */
function project(t: TestContext, n: number): string {
  const dir = tempDir(t);
  const files: Record<string, string> = {
    "package.json": '{"name":"many-files","version":"1.0.0","private":true}\n',
  };
  for (let i = 0; i < n; i++) {
    files[`src/m${String(i).padStart(5, "0")}.js`] =
      `module.exports = ${String(i)};\n`;
  }
  writeFiles(dir, files);
  return dir;
}

/** createLines are the `docker create` lines of the Run, in call order. */
function createLines(r: StandInRun): string[] {
  return r.docker.lines().filter((l) => l.startsWith("create "));
}

/**
 * containers are the containers of a Run in name order, each with the length of
 * its `docker create` line (the toolset lock container left out). What the names of one Run share, its prefix with
 * the run ID, is cut off, because it differs between Runs.
 */
function containers(r: StandInRun): [string, number][] {
  const named = createLines(r)
    .map((l): [string, number] => [
      l.split(" --name ")[1]?.split(" ")[0] ?? "",
      l.length,
    ])
    // The toolset lock container has a fixed name, not one with the run ID.
    .filter(([name]) => !name.includes("lock-toolset-"));
  const first = named[0]?.[0] ?? "";
  let shared = first.length;
  for (const [name] of named) {
    while (!name.startsWith(first.slice(0, shared))) shared--;
  }
  const prefix = first.slice(0, first.slice(0, shared).lastIndexOf("-") + 1);
  return named
    .map(([name, length]): [string, number] => [
      name.slice(prefix.length),
      length,
    ])
    .sort((x, y) => x[0].localeCompare(y[0]));
}

test(
  "every container of a Run on 2,500 files is created with a short line that is as long as for 250 files",
  { timeout: testTimeout },
  async (t) => {
    const small = await standInRun(t, ["test", project(t, 250)]);
    const large = await standInRun(t, ["test", project(t, 2_500)]);

    // Both Runs ask for the three Checks that took the file names as arguments.
    for (const r of [small, large]) {
      const ids = r.report.checks.map((c) => c.check_id);
      for (const id of ["modules.cycles", "types.strictness", "lint.typed"]) {
        assert.ok(ids.includes(id), id);
      }
    }
    const smallLines = createLines(small);
    const largeLines = createLines(large);
    assert.ok(smallLines.length >= 5, "the Run created containers");
    const longest = Math.max(...largeLines.map((l) => l.length));
    assert.ok(
      longest < lineLimit,
      `the longest docker create line has ${String(longest)} bytes`,
    );
    // The same containers, each created with a line of the same length.
    assert.deepEqual(containers(large), containers(small));
  },
);
