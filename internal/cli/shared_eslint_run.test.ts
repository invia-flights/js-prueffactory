import assert from "node:assert/strict";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker and a short time limit: several Checks read
// the one ESLint run of a package. When that run hits its time limit, the Run
// spends one time limit on it, not one per Check that reads it.
//
// The limit is generous next to the stand-in's answers: on a machine that is
// busy with a lot else, the other containers of the Run still finish inside it.

const testTimeout = 120_000;
const limitMs = 10_000;

/** readers are the Checks that read the combined ESLint run of typed-js-handlers (it has no Test code, so tests.smells does not apply). */
const readers = ["deps.engines", "lint.correctness", "quality.metrics"];

// The container of the shared run is named after the Context: jspf-<run>-eslint-C-0002.
const eslintContainer = /-eslint-C-\d+$/;

function eslintContainers(r: StandInRun): string[] {
  return r.docker.created().containers.filter((n) => eslintContainer.test(n));
}

function executionOf(r: StandInRun, checkID: string) {
  return r.report.checks.find((c) => c.check_id === checkID);
}

test(
  "a shared ESLint run that hits its time limit is started once, and every Check that reads it ends timed_out with the Check that started it named",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");

    const r = await standInRun(
      t,
      ["test", original],
      { containers: [{ match: { cmd: "/jspf/eslint-run.js" }, hang: true }] },
      { limits: { checkMs: limitMs } },
    );

    assert.equal(eslintContainers(r).length, 1, "one container for the run");
    const timedOut = r.report.checks
      .filter((c) => c.status === "timed_out")
      .map((c) => c.check_id);
    assert.deepEqual(
      timedOut.sort(),
      readers,
      "every Check that reads the run",
    );

    // The Check that started the run ran into its own limit as today.
    const started = r.report.checks.find(
      (c) => c.status === "timed_out" && /time limit of/.test(c.reason ?? ""),
    );
    assert.ok(started, "a Check that hit its own limit");
    for (const id of readers) {
      const e = executionOf(r, id);
      assert.equal(e?.reason_code, "timeout", id);
      if (e === started) continue;
      assert.equal(
        reasonOf(r, id),
        `the shared run hit its time limit in ${started.check_id}`,
        id,
      );
    }
    r.docker.assertNothingLeft();
    assert.equal(r.code, 2);
    assert.deepEqual(check(r.reportDir), []);
  },
);

test(
  "a shared ESLint run that failed for another reason than its time limit is handled as before: each Check reads the same failure and the run is not started again",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");

    const r = await standInRun(t, ["test", original], {
      containers: [
        {
          match: { cmd: "/jspf/eslint-run.js" },
          exit: 1,
          stderr: "eslint failed: stand-in failure\n",
        },
      ],
    });

    assert.equal(eslintContainers(r).length, 1);
    for (const id of readers) {
      const e = executionOf(r, id);
      assert.equal(e?.status, "tool_error", id);
      assert.equal(e.reason_code, "helper_failed", id);
      assert.match(reasonOf(r, id), /stand-in failure/, id);
    }
    assert.deepEqual(check(r.reportDir), []);
  },
);

test(
  "the file lists of the shared ESLint run, the Test code among them, reach the container as a file and not on its command line",
  { timeout: testTimeout },
  async (t) => {
    const original = copyProject(t, "project-eslint-test-code");

    const r = await standInRun(t, ["test", original]);

    const create = r.docker
      .lines()
      .filter(
        (l) =>
          l.startsWith("create ") &&
          eslintContainer.test(l.split(" --name ")[1]?.split(" ")[0] ?? ""),
      );
    assert.equal(create.length, 1);
    const [line] = create;
    assert.match(line ?? "", / \/jspf\/eslint-run\.js \/jspf\/input\.json$/);
    // The project's files are named in the file, not in the call.
    assert.doesNotMatch(line ?? "", /index\.(test\.)?js/);
    assert.doesNotMatch(line ?? "", /test\//);
  },
);
