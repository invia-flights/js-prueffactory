// Seam A without Docker: a Check that throws while the tool decides whether it
// applies costs only that Check (spec 15, ticket 01). The Check is replaced
// for the length of each test with one whose applicability function throws.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import {
  marker,
  ordinaryError,
  stackOverflow,
  throwingApplicability,
} from "../checks/applicability_throw.testutil.ts";
import type { Context } from "../discovery/discovery.ts";
import { call } from "./cli.testutil.ts";
import { type ListJSON, projectWith, rowOf } from "./listchecks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

const failing = "package.manifest";
const fixed = "the Check failed while the tool decided whether it applies";

const twoPackages = {
  "package.json": '{"name":"root"}',
  "api/package.json": '{"name":"api"}',
  "web/package.json": '{"name":"web"}',
};

async function listing(
  t: TestContext,
  dir: string,
): Promise<{
  list: ListJSON;
  stdout: string;
  stderr: string;
  code: number;
}> {
  const r = await call(noDocker(t), "list-checks", dir, "--format", "json");
  return {
    list: JSON.parse(r.stdout) as ListJSON,
    stdout: r.stdout,
    stderr: r.stderr,
    code: r.code,
  };
}

const failures: [string, () => unknown, string][] = [
  ["an ordinary error", ordinaryError, "Error"],
  ["a stack overflow", stackOverflow, "RangeError"],
  ["a thrown string", () => `text ${marker}`, "Error"],
];

describe("list-checks when a Check throws while the tool decides whether it applies", () => {
  for (const [name, failure, className] of failures) {
    test(`shows tool_error with the fixed reason and the class name for ${name}`, async (t) => {
      const dir = projectWith(t, twoPackages);
      const before = await listing(t, dir);
      assert.equal(before.code, 0, before.stderr);
      assert.equal(before.stderr, "");

      throwingApplicability(t, failing, failure);
      const after = await listing(t, dir);

      assert.equal(after.code, 0, after.stderr);
      const row = rowOf(after.list, failing);
      assert.ok(row.applicability.length > 0);
      for (const a of row.applicability) {
        assert.equal(a.applicability, "tool_error");
        assert.equal(a.reason, `${fixed}: ${className}`);
      }
      // Every other row is what it was without the throw.
      assert.deepEqual(
        after.list.checks.filter((c) => c.id !== failing),
        before.list.checks.filter((c) => c.id !== failing),
      );
      assert.deepEqual(after.list.contexts, before.list.contexts);
      // The error's message is project text: not in the listing.
      assert.ok(!after.stdout.includes(marker));
    });
  }

  test("prints one warning per failure with the Check ID and the stack on stderr", async (t) => {
    const dir = projectWith(t, twoPackages);
    throwingApplicability(t, failing, ordinaryError, (c) =>
      c.path.endsWith("api"),
    );

    const r = await listing(t, dir);

    assert.equal(r.code, 0, r.stderr);
    const warnings = r.stderr.split("\n").filter((l) => l.includes("warning:"));
    assert.equal(warnings.length, 1, r.stderr);
    assert.ok(warnings[0]?.includes(failing));
    assert.ok(r.stderr.includes("applicability_throw.testutil.ts"), r.stderr);
  });

  test("the guard works per Check and Context", async (t) => {
    const dir = projectWith(t, twoPackages);
    const before = await listing(t, dir);
    throwingApplicability(t, failing, ordinaryError, (c: Context) =>
      c.path.endsWith("api"),
    );

    const after = await listing(t, dir);

    const was = rowOf(before.list, failing).applicability;
    const now = rowOf(after.list, failing).applicability;
    assert.equal(now.length, was.length);
    for (const [i, a] of now.entries()) {
      if (a.path.endsWith("api")) {
        assert.equal(a.applicability, "tool_error");
      } else {
        assert.deepEqual(a, was[i]);
      }
    }
    assert.ok(now.some((a) => a.applicability === "tool_error"));
    assert.ok(now.some((a) => a.applicability !== "tool_error"));
  });

  test("the Markdown row reads tool_error with the reason", async (t) => {
    const dir = projectWith(t, twoPackages);
    throwingApplicability(t, failing, ordinaryError);

    const r = await call(noDocker(t), "list-checks", dir);

    assert.equal(r.code, 0, r.stderr);
    const row = r.stdout
      .split("\n")
      .find((l) => l.includes("`" + failing + "`"));
    assert.ok(row?.includes(`tool_error - ${fixed}: Error`), row);
    assert.ok(!r.stdout.includes(marker));
  });

  test("a Check the Selection leaves out is listed the same way", async (t) => {
    const dir = projectWith(t, twoPackages);
    throwingApplicability(t, failing, ordinaryError);

    const r = await call(
      noDocker(t),
      "list-checks",
      dir,
      "--only",
      "artifacts.structured",
      "--format",
      "json",
    );

    assert.equal(r.code, 0, r.stderr);
    const row = rowOf(JSON.parse(r.stdout) as ListJSON, failing);
    assert.equal(row.selected, false);
    assert.equal(row.applicability[0]?.applicability, "tool_error");
  });
});

interface RunChecks {
  checks: {
    check_id: string;
    context_id: string;
    selected: boolean;
    applicability: string;
    status: string;
    reason_code: string | null;
    reason: string | null;
  }[];
}

describe("a Run when a Check throws while the tool decides whether it applies", () => {
  for (const [name, failure, className] of failures) {
    test(`ends the Check as tool_error without running it, ${name}`, async (t) => {
      const original = projectDir(t);
      const count = throwingApplicability(t, failing, failure);

      const r = await standInRun(t, ["test", original, "--only", failing]);

      assert.equal(r.code, 2, r.stderr);
      assert.equal(count.ran, 0);
      const ex = (r.report as unknown as RunChecks).checks.filter(
        (e) => e.check_id === failing,
      );
      assert.ok(ex.length > 0);
      for (const e of ex) {
        assert.equal(e.selected, true);
        assert.equal(e.status, "tool_error");
        assert.equal(e.reason_code, "internal_error");
        assert.equal(e.reason, `${fixed}: ${className}`);
      }
      // One warning in the progress lines, with the Check ID and a stack.
      const warnings = r.stderr
        .split("\n")
        .filter((l) => l.includes("warning:") && l.includes(failing));
      assert.equal(warnings.length, ex.length, r.stderr);
      // The message is project text: in no field of the Report.
      for (const name of ["report.json", "report.md"]) {
        const text = readFileSync(join(r.reportDir, name), "utf8");
        assert.ok(!text.includes(marker), `${name} carries the marker`);
      }
    });
  }

  test("the other Checks keep their results", async (t) => {
    const original = projectDir(t);
    const baseline = await standInRun(t, [
      "test",
      original,
      "--only",
      `${failing},artifacts.structured`,
    ]);
    throwingApplicability(t, failing, ordinaryError);

    const r = await standInRun(t, [
      "test",
      original,
      "--only",
      `${failing},artifacts.structured`,
    ]);

    const statusOf = (s: typeof r, id: string): string[] =>
      (s.report as unknown as RunChecks).checks
        .filter((e) => e.check_id === id)
        .map((e) => e.status);
    assert.deepEqual(
      statusOf(r, "artifacts.structured"),
      statusOf(baseline, "artifacts.structured"),
    );
    assert.equal(r.code, 2);
  });

  test("a Selection that leaves the Check out reports it as deselected and keeps the exit code", async (t) => {
    const original = projectDir(t);
    const baseline = await standInRun(t, [
      "test",
      original,
      "--only",
      "artifacts.structured",
    ]);
    const count = throwingApplicability(t, failing, ordinaryError);

    const r = await standInRun(t, [
      "test",
      original,
      "--only",
      "artifacts.structured",
    ]);

    assert.equal(r.code, baseline.code, r.stderr);
    assert.equal(count.ran, 0);
    const ex = (r.report as unknown as RunChecks).checks.filter(
      (e) => e.check_id === failing,
    );
    assert.ok(ex.length > 0);
    for (const e of ex) {
      assert.equal(e.selected, false);
      assert.equal(e.status, "not_started");
      assert.equal(e.reason_code, "deselected");
    }
    assert.ok(
      !readFileSync(join(r.reportDir, "report.json"), "utf8").includes(marker),
    );
  });
});

function projectDir(t: TestContext): string {
  return copyProject(t, "failing-test");
}
