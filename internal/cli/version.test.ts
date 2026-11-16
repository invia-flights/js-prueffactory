// Seam A without Docker: `version` and `--version` (spec 24 ticket 01, finding
// C13). The line is name, version and commit separated by single spaces; run
// from the sources it has `source` in place of the commit, and the build of a
// tree packed with --allow-dirty ends it with `dirty` (ticket 02).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { producer } from "../engine/assemble.ts";
import { runMain } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { versionLine } from "./version.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const repoRoot = join(import.meta.dirname, "..", "..");
const sha = "0123456789abcdef0123456789abcdef01234567";

describe("version and --version", () => {
  for (const args of [["version"], ["--version"]]) {
    test(`js-prueffactory ${args.join(" ")} prints one line and exits with 0, with no Docker`, async (t) => {
      // The environment has no docker on its PATH: a Docker call would fail.
      const got = await runMain(args, { env: noDocker(t) });
      assert.equal(got.exitCode, 0);
      assert.equal(got.stderr.toString(), "");
      const manifest = JSON.parse(
        readFileSync(join(repoRoot, "package.json"), "utf8"),
      ) as { version: string };
      // Run from the sources: no commit stamp, so `source`.
      assert.equal(
        got.stdout.toString(),
        `js-prueffactory ${manifest.version} source\n`,
      );
    });
  }

  test("both spellings print the same bytes", async () => {
    const a = await runMain(["version"]);
    const b = await runMain(["--version"]);
    assert.equal(a.stdout.toString(), b.stdout.toString());
  });

  for (const args of [
    ["version", "."],
    ["version", "--format", "json"],
    ["--version", "extra"],
  ]) {
    test(`js-prueffactory ${args.join(" ")} is a usage error`, async () => {
      const got = await runMain(args);
      assert.equal(got.exitCode, 3);
      assert.equal(got.stdout.toString(), "");
      assert.match(
        got.stderr.toString(),
        /^js-prueffactory: version takes no argument, got "[^"\n]*"\n$/,
      );
    });
  }

  test("a stamped build prints the commit in place of `source`", () => {
    assert.equal(
      versionLine({
        name: "js-prueffactory",
        version: "1.2.3",
        vcs_revision: sha,
        vcs_dirty: false,
      }),
      `js-prueffactory 1.2.3 ${sha}\n`,
    );
    assert.equal(
      versionLine({
        name: "js-prueffactory",
        version: "1.2.3",
        vcs_revision: null,
        vcs_dirty: false,
      }),
      "js-prueffactory 1.2.3 source\n",
    );
  });

  test("a dirty build ends its line with the word dirty", () => {
    assert.equal(
      versionLine({
        name: "js-prueffactory",
        version: "1.2.3",
        vcs_revision: sha,
        vcs_dirty: true,
      }),
      `js-prueffactory 1.2.3 ${sha} dirty\n`,
    );
  });

  test("the line holds the version that producer of the Report holds", async (t) => {
    const p = producer();
    const got = await runMain(["version"]);
    assert.equal(
      got.stdout.toString(),
      `${p.name} ${p.version} ${p.vcs_revision ?? "source"}\n`,
    );
    // The Report of a whole Run carries the same producer.
    const run = await standInRun(t, [
      "test",
      join(repoRoot, "testdata", "projects", "clean-mocha"),
      "--only",
      "package.manifest",
    ]);
    const report = JSON.parse(
      readFileSync(join(run.reportDir, "report.json"), "utf8"),
    ) as { producer: { name: string; version: string; vcs_dirty: unknown } };
    assert.equal(report.producer.name, p.name);
    assert.equal(report.producer.version, p.version);
    // Run from the sources: not a dirty build, and the line has three fields.
    assert.equal(report.producer.vcs_dirty, false);
    assert.equal(got.stdout.toString().trimEnd().split(" ").length, 3);
  });
});
