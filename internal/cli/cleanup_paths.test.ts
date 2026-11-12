import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import { join } from "node:path";

import { tempDir } from "./cli.testutil.ts";
import {
  assertHardStopSweep,
  hardStoppedRun,
  interruptedRun,
} from "./interrupts.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  assertCleanedUp,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: every way a Run ends, and what the record
// of the stand-in says about its cleanup. Whatever the exit path, every
// container, network and volume the Run created is removed, apart from the
// shared cache volumes, and the Run's temporary folder is empty again.
//
// One table, one test per exit path: a path whose cleanup is missing fails
// under its own name.

interface ExitPath {
  /** name is the exit path, as the test is named. */
  name: string;
  /** run drives a Run to the end of that path. */
  run: (t: TestContext) => Promise<StandInRun>;
  /** exit is the exit code the path ends with. */
  exit: number;
  /** status is the status of the Run in its Report; empty when it has none. */
  status: string;
  /**
   * endsEarly is set for a path that a slow machine can end before the Run
   * made its first volume: the Budget runs from the start of the Run. The
   * path then proves less, never something false.
   */
  endsEarly?: boolean;
}

const hangingParse = {
  match: { cmd: "/jspf/syntax-parse.js" },
  hang: true,
} as const;

// A few Checks of typed-js-handlers, which has no dependencies and no test
// runner, so that the default scenario is a clean Run and a Run is short.
const someChecks = ["--only", "syntax.parse,security.secrets,lint.correctness"];

const exitPaths: ExitPath[] = [
  {
    name: "a clean end",
    exit: 0,
    status: "completed",
    run: (t) =>
      standInRun(t, [
        "test",
        copyProject(t, "typed-js-handlers"),
        ...someChecks,
      ]),
  },
  {
    // The runner that the test script names is not installed: a Gate.
    name: "a Run with a Gate",
    exit: 1,
    status: "completed",
    run: (t) =>
      standInRun(t, [
        "test",
        copyProject(t, "failing-test"),
        "--only",
        "tests.existing",
      ]),
  },
  {
    name: "a cancelled Run",
    exit: 130,
    status: "cancelled",
    run: (t) =>
      interruptedRun(
        t,
        ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
        { daemon: { cpus: 2 }, containers: [hangingParse] },
        /-syntax-/,
      ),
  },
  {
    name: "the hard stop",
    exit: 130,
    status: "",
    run: async (t) => {
      const h = await hardStoppedRun(
        t,
        ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
        { daemon: { cpus: 2 }, containers: [hangingParse] },
        /-syntax-/,
      );
      // The cleanup of the hard stop is its own: a second look at the daemon.
      assertHardStopSweep(h);
      return h.r;
    },
  },
  {
    // The Budget ends while a container hangs; the reserve is what is left
    // for the Report.
    name: "a Budget that ends",
    exit: 2,
    status: "incomplete",
    endsEarly: true,
    run: (t) =>
      standInRun(
        t,
        ["test", copyProject(t, "typed-js-handlers"), "--budget", "10s"],
        { daemon: { cpus: 2 }, containers: [hangingParse] },
        { limits: { reserveMs: 2_000, minimumWorkMs: 1_000 } },
      ),
  },
  {
    name: "a Check that times out",
    exit: 2,
    status: "incomplete",
    run: (t) =>
      standInRun(
        t,
        ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
        { daemon: { cpus: 2 }, containers: [hangingParse] },
        { limits: { checkMs: 3_000 } },
      ),
  },
  {
    // The Snapshot cannot be copied into its container. The Run goes on
    // without its containers and ends with a Report.
    name: "a Preparation failure",
    exit: 2,
    status: "incomplete",
    run: (t) =>
      standInRun(
        t,
        ["test", copyProject(t, "typed-js-handlers"), ...someChecks],
        {
          calls: [
            {
              match: "cp - *-loader1:/volume",
              exit: 1,
              stderr: "Error response from daemon: copy refused\n",
            },
          ],
        },
      ),
  },
  {
    // A daemon that reports -1 CPUs gives a Report that fails the schema.
    name: "a Report that fails its own validation",
    exit: 3,
    status: "",
    run: (t) =>
      standInRun(
        t,
        [
          "test",
          copyProject(t, "typed-js-handlers"),
          ...someChecks,
          "--output-dir",
          join(tempDir(t), "report"),
        ],
        { daemon: { cpus: -1 } },
      ),
  },
];

describe("every exit path of a Run removes what the Run created", () => {
  for (const path of exitPaths) {
    test(path.name, { timeout: 120_000 }, async (t) => {
      const r = await path.run(t);

      assert.equal(r.code, path.exit, r.stderr);
      if (path.status !== "") {
        assert.equal(r.report.run.status, path.status);
      }
      // The Run made something to remove: a path that stopped before its
      // first volume would pass for a path that cleans up.
      const made = r.docker.created();
      assert.ok(
        path.endsEarly === true ||
          made.volumes.some((v) => v.endsWith("-snapshot")),
        `the ${path.name} made no Snapshot volume: ${JSON.stringify(made)}`,
      );
      assertCleanedUp(r);
    });
  }
});
