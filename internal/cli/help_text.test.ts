// Seam A without Docker: the help text (spec 22 ticket 14, finding C7). The
// README's flag table is compared with it in the contract test
// (internal/contract/readme_contract.test.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { call, project, runMain } from "./cli.testutil.ts";
import { listChecksJSON, testdataProject } from "./listchecks.testutil.ts";
import { usageText } from "./usage_text.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

describe("help, --help and -h", () => {
  for (const args of [["help"], ["--help"], ["-h"], ["help", "test"]]) {
    test(`js-prueffactory ${args.join(" ")} prints the usage text and exits with 0`, async () => {
      const got = await runMain(args);
      assert.equal(got.exitCode, 0);
      assert.equal(got.stderr.toString(), "");
      assert.equal(got.stdout.toString(), usageText);
    });
  }

  for (const command of ["test", "benchmark", "list-checks"]) {
    test(`${command} -h prints the same text and exits with 0`, async () => {
      const got = await runMain([command, "-h"]);
      assert.equal(got.exitCode, 0);
      assert.equal(got.stdout.toString(), usageText);
    });
  }

  test("the sentence about --fast is true: list-checks marks only planned Checks as skipped by it", async (t) => {
    const l = await listChecksJSON(
      t,
      testdataProject("clean-mocha"),
      "--fast",
      "--format",
      "json",
    );
    const marked = l.checks.filter((c) => c.skipped_by_fast);
    assert.ok(marked.length > 0, "the planned Checks are marked");
    assert.deepEqual(
      marked.filter((c) => c.status !== "planned").map((c) => c.id),
      [],
      "an implemented Check is marked: reword the sentence about --fast in the help text and the README",
    );
    assert.match(
      usageText,
      /This build implements none of them:\nlist-checks marks only planned Checks\./,
    );
  });

  test("the text names the help command", () => {
    assert.match(usageText, /^ {2}js-prueffactory help$/m);
  });

  test("the text lists the version command with one line and says what it prints", () => {
    assert.match(usageText, /^ {2}js-prueffactory version$/m);
    assert.match(
      usageText,
      /^version and --version print one line, the name, the version and the commit\nof the build \(source for a build run from the sources\), and exit with 0\.$/m,
    );
  });
});

describe("a missing or unknown command prints the text on stderr", () => {
  test("no command", async () => {
    const got = await runMain([]);
    assert.equal(got.exitCode, 3);
    assert.equal(got.stdout.toString(), "");
    assert.equal(
      got.stderr.toString(),
      "js-prueffactory: no command given\n" + usageText,
    );
  });

  test("an unknown command", async () => {
    const got = await runMain(["frobnicate"]);
    assert.equal(got.exitCode, 3);
    assert.equal(got.stdout.toString(), "");
    assert.equal(
      got.stderr.toString(),
      'js-prueffactory: unknown command "frobnicate"\n' + usageText,
    );
  });
});

describe("list-checks takes one format", () => {
  test("a list is refused with a message that names both values", async (t) => {
    const r = await call(
      noDocker(t),
      "list-checks",
      project(t),
      "--format",
      "json,markdown",
    );
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /--format must be markdown or json for list-checks/);
  });
});
