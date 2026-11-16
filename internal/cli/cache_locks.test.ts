import assert from "node:assert/strict";
import { cpSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { formatRFC3339 } from "../gocompat/time.ts";
import type { Limits } from "../limits/limits.ts";
import {
  type Scenario,
  type StandInDocker,
  standInDocker,
} from "../testkit/docker.testutil.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { advisoryLockName } from "../toolvolume/advisorydb.ts";
import { kubernetesLockName } from "../toolvolume/kubernetesschemas.ts";
import {
  deadPid,
  gone,
  hour,
  live,
  lockCreates,
  plantWhenPreparing,
  reached,
  released,
} from "./lock_holders.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import {
  assertCleanedUp,
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker of the test kit (spec 16, ticket 18; D4, D5,
// C9): the locks of the advisory database volume and of the Kubernetes schema
// volume are containers in the Docker daemon, like the lock of the toolset
// volume, and the Run needs no folder of its own for them. Two Runs of one
// process stand for two Runs on one daemon: they share the stand-in docker.

const projectFolder = join(
  import.meta.dirname,
  "..",
  "..",
  "testdata",
  "projects",
);

/** kubeconform answers that it found no resource to check. */
const kubeconform = {
  match: { image: "kubeconform" },
  stdout: '{"resources":[]}',
} as const;

/** Cache is one of the two shared cache volumes with its lock. */
interface Cache {
  readonly what: string;
  readonly lock: string;
  /** only is the --only list: the Checks that use the cache and one that does not. */
  readonly only: string;
  readonly checkID: string;
  readonly reasonCode: string;
  /** progress is the line that says a Run waits for the lock. */
  readonly waiting: RegExp;
  /** filling is the line of a Run that begins to fill the volume. */
  readonly filling: string;
  /** reused is the line of a Run that found the volume filled. */
  readonly reused: string;
  /** held is the scenario of an empty volume that the first Run fills; the step that fills it waits for the gate. */
  held(gate: string): Scenario;
  /** fillSteps are the containers that fill the volume, by name. */
  readonly fillSteps: readonly string[];
}

const caches: readonly Cache[] = [
  {
    what: "advisory database",
    lock: advisoryLockName,
    only: "security.dependencies,security.secrets",
    checkID: "security.dependencies",
    reasonCode: "advisory_database_unavailable",
    waiting: /waiting for the advisory database lock jspf-lock-advisorydb/,
    filling: "downloading the advisory database",
    reused: "reusing the advisory database",
    held: (gate) => ({
      containers: [
        kubeconform,
        // Empty until the swap has filled it; the date is the one the swap writes.
        {
          match: { name: "advisorydb-probe" },
          exit: 1,
          filledOnly: true,
          stdout: formatRFC3339(new Date()) + "\n",
        },
        { match: { name: "advisorydb-download" }, gate },
        { match: { name: "advisorydb-swap" }, fills: true },
      ],
    }),
    fillSteps: ["advisorydb-download"],
  },
  {
    what: "Kubernetes schema",
    lock: kubernetesLockName,
    only: "repository.kubernetes,security.secrets",
    checkID: "repository.kubernetes",
    reasonCode: "kubernetes_schemas_unavailable",
    waiting:
      /waiting for the Kubernetes schema lock jspf-lock-kubernetes-schemas/,
    filling: "fetching the Kubernetes",
    reused: "reusing the Kubernetes",
    held: (gate) => ({
      containers: [
        kubeconform,
        { match: { name: "k8s-schemas-probe" }, exit: 1, filledOnly: true },
        { match: { name: "k8s-schemas-fetch" }, fills: true, gate },
      ],
    }),
    fillSteps: ["k8s-schemas-fetch"],
  },
];

/** project is a copy of typed-js-handlers with a Kubernetes manifest, so that both caches are used. */
function project(t: TestContext): string {
  const original = copyProject(t, "typed-js-handlers");
  cpSync(
    join(projectFolder, "ci-files", "k8s", "deployment.yaml"),
    join(original, "deployment.yaml"),
  );
  return original;
}

function checkOf(r: StandInRun, id: string): StandInRun["report"]["checks"][0] {
  const c = r.report.checks.find((e) => e.check_id === id);
  assert.ok(c !== undefined, `the Report has no Check ${id}`);
  return c;
}

const allCaches =
  "security.dependencies,repository.kubernetes,security.secrets";

describe("locks of the cache volumes", { concurrency: 4 }, () => {
  test("a Run whose home folder cannot be written completes, and the Checks that use the caches run", async (t) => {
    // A file where the home folder should be: no folder can be made below it,
    // whoever runs the test. The CI container of D4 has HOME=/.
    const home = join(tempDir(t), "not-a-folder");
    writeFileSync(home, "");

    const r = await standInRun(
      t,
      ["test", project(t), "--only", allCaches],
      { containers: [kubeconform] },
      { env: { HOME: home, XDG_CACHE_HOME: "" } },
    );

    assert.equal(r.code, 0, r.stderr);
    for (const id of allCaches.split(",")) {
      assert.equal(checkOf(r, id).status, "completed", `${id}\n${r.stderr}`);
    }
    assert.doesNotMatch(r.stderr, /cache folder/);
    assertCleanedUp(r);
  });

  test("a Run creates no file in the home folder or in a cache folder", async (t) => {
    const home = tempDir(t);
    const xdgCache = tempDir(t);
    // The report folder (XDG_STATE_HOME) and the temporary folder are the only
    // places the Run may write to.
    const r = await standInRun(
      t,
      ["test", project(t), "--only", allCaches],
      { containers: [kubeconform] },
      { env: { HOME: home, XDG_CACHE_HOME: xdgCache } },
    );

    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      readdirSync(home),
      [],
      "the Run wrote into the home folder",
    );
    assert.deepEqual(
      readdirSync(xdgCache),
      [],
      "the Run read XDG_CACHE_HOME and wrote into it",
    );
    assertCleanedUp(r);
  });

  /** start begins a Run that needs the cache of the cache under test. */
  function start(
    t: TestContext,
    cache: Cache,
    docker: StandInDocker,
    limits: Partial<Limits>,
    onLine: (line: string) => void = () => undefined,
  ): Promise<StandInRun> {
    return standInRun(
      t,
      ["test", project(t), "--only", cache.only],
      {},
      {
        docker,
        limits: { cleanupLockWaitMs: 100, daemonLockPollMs: 20, ...limits },
        onStderrLine: onLine,
      },
    );
  }

  for (const cache of caches) {
    test(`two Runs on one daemon take the ${cache.what} lock in turn and download once`, async (t) => {
      // A test that fails before it opens the gate must not leave a Run waiting.
      // The hook comes before the folder is made, so it runs before the folder goes.
      let gate = "";
      t.after(() => {
        if (gate !== "") {
          writeFileSync(gate, "");
        }
      });
      gate = join(tempDir(t), "open");
      const docker = standInDocker(t, cache.held(gate));
      const first: string[] = [];
      const second: string[] = [];
      const one = start(t, cache, docker, {}, (l) => first.push(l));
      await reached(first, cache.filling);
      const two = start(t, cache, docker, {}, (l) => second.push(l));
      await reached(second, `waiting for the ${cache.what} lock`);
      // The second Run has had the time to start its own download, if it could.
      await new Promise((resolve) => setTimeout(resolve, 500));
      writeFileSync(gate, "");

      const [a, b] = [await one, await two];

      assert.equal(a.code, 0, a.stderr);
      assert.equal(b.code, 0, b.stderr);
      for (const step of cache.fillSteps) {
        const made = docker
          .created()
          .containers.filter((n) => n.endsWith(`-${step}`));
        assert.equal(made.length, 1, `${step}: ${made.join(", ")}`);
      }
      assert.ok(
        second.some((l) => l.includes(cache.reused)),
        second.join("\n"),
      );
      assert.ok(
        lockCreates(docker, cache.lock).length >= 3,
        "the second Run did not wait for the lock",
      );
      assert.ok(
        released(docker, cache.lock) > 0,
        "the lock was not removed after the download",
      );
      docker.assertNothingLeft();
    });

    test(`the ${cache.what} lock of a holder that is alive is waited for until the step limit, and the Checks end cache_lock_busy naming the holder`, async (t) => {
      const docker = standInDocker(t, { containers: [kubeconform] });
      const holder = live(new Date(Date.now() + hour));

      const r = await start(
        t,
        cache,
        docker,
        { cacheStepMs: 1_500 },
        plantWhenPreparing(docker, cache.lock, holder),
      );

      const check = checkOf(r, cache.checkID);
      assert.equal(check.status, "infrastructure_error");
      assert.equal(check.reason_code, "cache_lock_busy");
      const reason = reasonOf(r, cache.checkID);
      assert.ok(reason.includes(cache.lock), reason);
      assert.ok(reason.includes(hostname()), reason);
      assert.ok(reason.includes(holder.runID), reason);
      assert.ok(reason.includes(formatRFC3339(holder.taken)), reason);
      assert.ok(lockCreates(docker, cache.lock).length >= 3);
      assert.equal(
        released(docker, cache.lock),
        -1,
        "it removed a foreign lock",
      );
      assert.ok(docker.left().containers.includes(cache.lock));
      assert.equal(checkOf(r, "security.secrets").status, "completed");
    });

    test(`the ${cache.what} lock past its deadline, or of a dead process, is taken over`, async (t) => {
      for (const holder of [
        gone(),
        { ...live(new Date(Date.now() + hour)), pid: deadPid() },
      ]) {
        const docker = standInDocker(t, { containers: [kubeconform] });

        const r = await start(
          t,
          cache,
          docker,
          {},
          plantWhenPreparing(docker, cache.lock, holder),
        );

        assert.equal(r.code, 0, r.stderr);
        assert.equal(checkOf(r, cache.checkID).status, "completed");
        assert.equal(lockCreates(docker, cache.lock).length, 2);
        assertCleanedUp(r);
      }
    });

    test(`a failure of the ${cache.what} lock step other than a held lock keeps its own cause`, async (t) => {
      const docker = standInDocker(t, {
        containers: [kubeconform],
        calls: [
          {
            match: `create --name ${cache.lock} *`,
            exit: 1,
            stderr: "Error response from daemon: no space left on device\n",
          },
        ],
      });

      const r = await start(t, cache, docker, {});

      const check = checkOf(r, cache.checkID);
      assert.equal(check.status, "infrastructure_error");
      assert.equal(check.reason_code, cache.reasonCode);
      assert.match(reasonOf(r, cache.checkID), /no space left on device/);
      assert.doesNotMatch(reasonOf(r, cache.checkID), /busy|held/);
      assert.equal(lockCreates(docker, cache.lock).length, 1);
    });
  }
});
