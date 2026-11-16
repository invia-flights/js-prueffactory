import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { standInDocker } from "../testkit/docker.testutil.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { envOf, never, standInDriver } from "./docker.testutil.ts";
import {
  apiAtLeast,
  ContainerInterrupted,
  ContainerOutputLost,
  Driver,
  env,
  locate,
  proxySecrets,
} from "./driver.ts";

test("locate finds the docker CLI on PATH", (t) => {
  const docker = standInDocker(t);
  assert.equal(
    locate(envOf({ PATH: "/nonexistent:" + docker.dir })),
    join(docker.dir, "docker"),
  );
});

test("locate reports a missing CLI", (t) => {
  const empty = tempDir(t);
  assert.throws(() => locate(envOf({ PATH: empty })), /docker CLI/);
});

test("preflight reports an unreachable daemon", async (t) => {
  const docker = standInDocker(t, {
    calls: [
      {
        match: "info*",
        exit: 1,
        stderr:
          "Cannot connect to the Docker daemon at unix:///x.sock. Is the docker daemon running?\n",
      },
    ],
  });
  await assert.rejects(new Driver(docker.exe, undefined).preflight(never), {
    message:
      "the Docker daemon is not reachable: Cannot connect to the Docker daemon at unix:///x.sock. Is the docker daemon running?",
  });
});

test("preflight reads the daemon facts", async (t) => {
  const docker = standInDocker(t, {
    daemon: {
      serverVersion: "29.4.0",
      apiVersion: "1.56",
      cpus: 8,
      memoryBytes: 17179869184,
    },
  });
  const info = await new Driver(docker.exe, undefined).preflight(never);
  assert.deepEqual(info, {
    serverVersion: "29.4.0",
    apiVersion: "1.56",
    cpus: 8,
    memoryBytes: 17179869184,
  });
});

test("API versions compare by major and minor; an unreadable one is too old", () => {
  assert.equal(apiAtLeast("1.41", "1.41"), true);
  assert.equal(apiAtLeast("1.56", "1.41"), true);
  assert.equal(apiAtLeast("2.0", "1.41"), true);
  assert.equal(apiAtLeast("1.41.9", "1.41"), true);
  assert.equal(apiAtLeast("1.40", "1.41"), false);
  assert.equal(apiAtLeast("", "1.41"), false);
  assert.equal(apiAtLeast("v1.50", "1.41"), false);
});

test("containers can only mount run-owned volumes, never host paths", async (t) => {
  const { d, rec } = standInDriver(t);
  for (const bad of [
    "/Users/me/project",
    "./relative",
    "../up",
    "~/home",
    "name with space",
  ]) {
    await assert.rejects(
      d.runContainer(never, {
        image: "node@sha256:x",
        cmd: ["true"],
        mounts: [{ volume: bad, path: "/work" }],
      }),
      /volume/,
      bad,
    );
  }
  assert.deepEqual(rec.calls(), []);
});

test("resource names carry the run prefix", () => {
  const d = new Driver("docker", undefined).withScope({
    runID: "20261025T101500Z-x-aaaa",
    host: "",
    pid: 0,
    deadline: new Date(0),
  });
  assert.equal(d.name("net"), "jspf-20261025T101500Z-x-aaaa-net");
});

test("the CLI gets only the Docker-related variables of the environment", () => {
  assert.deepEqual(
    env(
      envOf({
        PATH: "/bin",
        DOCKER_HOST: "tcp://d:2375",
        AWS_SECRET_ACCESS_KEY: "nope",
        HOME: "/home/u",
      }),
    ),
    ["PATH=/bin", "HOME=/home/u", "DOCKER_HOST=tcp://d:2375"],
  );
  assert.equal(env(envOf({})), undefined);
});

test("the CLI gets the SSH agent socket and the proxy variables in both spellings, and only the ones the lookup holds", () => {
  assert.deepEqual(
    env(
      envOf({
        PATH: "/bin",
        SSH_AUTH_SOCK: "/run/agent.sock",
        HTTPS_PROXY: "http://proxy.example.test:3128",
        https_proxy: "http://proxy.example.test:3129",
        NO_PROXY: "",
        ALL_PROXY: "socks5://proxy.example.test:1080",
      }),
    ),
    [
      "PATH=/bin",
      "SSH_AUTH_SOCK=/run/agent.sock",
      "HTTPS_PROXY=http://proxy.example.test:3128",
      "https_proxy=http://proxy.example.test:3129",
      "ALL_PROXY=socks5://proxy.example.test:1080",
    ],
  );
});

test("labels carry the deadline as RFC 3339 in UTC without fractions", () => {
  const d = new Driver("docker", undefined).withScope({
    runID: "20261025T101500Z-x-aaaa",
    host: "",
    pid: 0,
    deadline: new Date("2026-10-25T10:15:00.123+02:00"),
  });
  assert.ok(
    d.labels().includes("js-prueffactory.deadline=2026-10-25T08:15:00Z"),
  );
});

test("a failing call says in words what it did, with the exit code and the last stderr line", async (t) => {
  const { d } = standInDriver(t, {
    calls: [
      {
        match: "volume*",
        exit: 4,
        stderr: "warning\nError response from daemon: boom\n",
      },
    ],
  });
  await assert.rejects(d.createVolume(never, "data"), {
    message:
      "creating the volume failed (exit 4): Error response from daemon: boom",
  });
});

// The arguments of a docker call can hold a secret: the value of an --env, the
// name of an image. An error of the call says in words what it did (spec 25,
// ticket 18) and names the exit code and never repeats the arguments (spec 21,
// ticket 24; finding D9).
test("the error of a failed docker call holds the action in words and the exit code and none of the arguments", async (t) => {
  const secret = "sk_prod_driver_a41c7e90";
  const { d } = standInDriver(t, {
    calls: [{ match: "create *", exit: 125, stderr: "Error: boom\n" }],
  });
  await assert.rejects(
    d.startService(never, {
      name: "svc",
      alias: "db",
      image: "postgres@sha256:" + "a".repeat(64),
      env: { POSTGRES_PASSWORD: secret },
      network: "jspf-net",
    }),
    (err: Error) => {
      assert.equal(
        err.message,
        "creating the container failed (exit 125): Error: boom",
      );
      return true;
    },
  );
});

test("a failed call of a network or a volume names the kind of resource and the action", async (t) => {
  const { d } = standInDriver(t, {
    calls: [{ match: "network *", exit: 1, stderr: "gone\n" }],
  });
  await assert.rejects(d.removeNetwork("jspf-net-secretish"), {
    message: "removing the network failed (exit 1): gone",
  });
});

test("an argument with a NUL byte fails the call without a word of the argument", async (t) => {
  const secret = "sk_prod_driver_nul_93b2d0f1";
  const { d, rec } = standInDriver(t);
  await assert.rejects(
    d.output(never, ["create", "--env", `K=${secret}\0tail`]),
    (err: Error) => {
      assert.equal(
        err.message,
        "creating the container: an argument holds a NUL byte",
      );
      assert.ok(!JSON.stringify(err.cause ?? "").includes(secret));
      assert.ok(
        !(err.cause instanceof Error && err.cause.message.includes(secret)),
      );
      return true;
    },
  );
  assert.deepEqual(rec.calls(), []);
});

test("a Service is refused when a value of its environment holds a NUL byte, and the error names only the variable", async (t) => {
  const secret = "sk_prod_service_nul_5e07c2a8";
  const { d, rec } = standInDriver(t);
  await assert.rejects(
    d.startService(never, {
      name: "svc",
      alias: "db",
      image: "postgres@sha256:" + "a".repeat(64),
      env: { POSTGRES_PASSWORD: `${secret}\0tail` },
      network: "jspf-net",
    }),
    (err: Error) => {
      assert.equal(
        err.message,
        'refusing to pass the environment variable "POSTGRES_PASSWORD" to a Service: its value holds a NUL byte',
      );
      return true;
    },
  );
  assert.deepEqual(rec.calls(), []);
});

test("a container is refused like a Service when a value of its environment holds a NUL byte", async (t) => {
  const secret = "sk_prod_container_nul_8a31f6d2";
  const { d, rec } = standInDriver(t);
  await assert.rejects(
    d.runContainer(never, {
      image: "node@sha256:x",
      cmd: ["true"],
      network: "none",
      env: { API_TOKEN: `${secret}\0tail` },
    }),
    (err: Error) => {
      assert.equal(
        err.message,
        'refusing to pass the environment variable "API_TOKEN" to a container: its value holds a NUL byte',
      );
      return true;
    },
  );
  assert.deepEqual(rec.calls(), []);
});

test("a call on an ended signal fails as a cancelled Go context", async (t) => {
  const { d, rec } = standInDriver(t);
  await assert.rejects(d.createVolume(AbortSignal.abort(), "data"), {
    message: "creating the volume: context canceled",
  });
  const timedOut = AbortSignal.timeout(0);
  await new Promise((r) => setTimeout(r, 5));
  await assert.rejects(d.createVolume(timedOut, "data"), {
    message: "creating the volume: context deadline exceeded",
  });
  assert.deepEqual(rec.calls(), []);
});

test(
  "a cancelled container run removes its container",
  { timeout: 120_000 },
  async (t) => {
    const { d, rec } = standInDriver(t, { fallback: { hang: true } });
    const ac = new AbortController();
    // Cancel once the container runs.
    const poll = setInterval(() => {
      if (rec.lines().some((l) => l.startsWith("start "))) {
        clearInterval(poll);
        setTimeout(() => {
          ac.abort();
        }, 100);
      }
    }, 20);
    // The container never ends by itself: a cancel that did not end the call
    // would leave the test waiting, and its own time limit fails it.
    await assert.rejects(
      d.runContainer(ac.signal, {
        image: "node@sha256:x",
        cmd: ["true"],
        network: "none",
      }),
      /context canceled/,
    );
    const last = rec.lines().at(-1) ?? "";
    assert.match(
      last,
      /^rm --force --volumes jspf-20261025T101500Z-x-aaaa-c\d+$/,
    );
  },
);

test(
  "a container that the signal ends keeps what it wrote, and the error reads as the context error",
  { timeout: 120_000 },
  async (t) => {
    const { d, rec } = standInDriver(t, {
      fallback: { hang: true, stdout: "first\nsecond\n", stderr: "warn\n" },
    });
    const ac = new AbortController();
    // The Check's time limit is a timeout signal; end it once the container runs.
    const poll = setInterval(() => {
      if (rec.lines().some((l) => l.startsWith("start "))) {
        clearInterval(poll);
        setTimeout(() => {
          ac.abort(new DOMException("timed out", "TimeoutError"));
        }, 500);
      }
    }, 20);

    const err = await d
      .runContainer(ac.signal, {
        image: "node@sha256:x",
        cmd: ["true"],
        network: "none",
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    assert.ok(err instanceof ContainerInterrupted, String(err));
    assert.equal(err.stdout.toString(), "first\nsecond\n");
    assert.equal(err.stderr.toString(), "warn\n");
    assert.match(err.message, /context deadline exceeded/);
    assert.match(
      rec.lines().at(-1) ?? "",
      /^rm --force --volumes jspf-20261025T101500Z-x-aaaa-c\d+$/,
    );
  },
);

// abortWhileWaiting ends the signal with reason once the driver waits for a
// container whose attach was lost: after its first question about the state
// (right after the attach) it asks a second time, and the signal ends while
// that answer is on its way or the driver pauses.
function abortWhileWaiting(
  rec: { lines(): string[] },
  ac: AbortController,
  reason: unknown,
): void {
  const poll = setInterval(() => {
    if (rec.lines().filter((l) => l.startsWith("inspect ")).length >= 2) {
      clearInterval(poll);
      ac.abort(reason);
    }
  }, 5);
}

const lostSpec = {
  image: "node@sha256:x",
  cmd: ["true"],
  network: "none",
} as const;

test("a container that still runs after its attach failed is waited for, and its output is reported as lost", async (t) => {
  const { d, rec } = standInDriver(t, {
    fallback: {
      stdout: "half of the output\n",
      lostAttach: { stillRunning: 2 },
    },
  });

  const err = await d.runContainer(never, lostSpec).then(
    () => undefined,
    (e: unknown) => e,
  );

  assert.ok(err instanceof ContainerOutputLost, String(err));
  assert.equal(err.stdout.toString(), "half of the output\n");
  assert.match(err.message, /connection to the container was lost/);
  assert.doesNotMatch(err.message, /time limit/);
  // The driver asked for the state until the container ended, and removed it.
  const inspects = rec.lines().filter((l) => l.startsWith("inspect "));
  assert.equal(inspects.length, 3);
  assert.equal(rec.lines().filter((l) => l.startsWith("stop ")).length, 0);
  assert.match(
    rec.lines().at(-1) ?? "",
    /^rm --force --volumes jspf-20261025T101500Z-x-aaaa-c\d+$/,
  );
  rec.assertNothingLeft();
});

test(
  "a container that never ends after a lost attach is stopped and removed at the limit, and its output is still reported as lost",
  { timeout: 120_000 },
  async (t) => {
    const { d, rec } = standInDriver(t, {
      fallback: {
        stdout: "half\n",
        lostAttach: { stillRunning: "forever" },
      },
    });
    const ac = new AbortController();
    abortWhileWaiting(rec, ac, new DOMException("timed out", "TimeoutError"));

    // A wait that ignored the limit would leave the test waiting, and its own
    // time limit fails it.
    const err = await d.runContainer(ac.signal, lostSpec).then(
      () => undefined,
      (e: unknown) => e,
    );

    assert.ok(err instanceof ContainerOutputLost, String(err));
    assert.equal(err.stdout.toString(), "half\n");
    assert.match(err.message, /did not end within its time limit/);
    const lines = rec.lines();
    const stop = lines.findIndex((l) => l.startsWith("stop "));
    const rm = lines.findIndex((l) => l.startsWith("rm "));
    assert.ok(
      stop >= 0 && rm > stop,
      `stop then rm expected in ${String(lines)}`,
    );
    rec.assertNothingLeft();
  },
);

test(
  "a cancellation while the driver waits for a container whose attach was lost interrupts the run, as anywhere else",
  { timeout: 120_000 },
  async (t) => {
    const { d, rec } = standInDriver(t, {
      fallback: { lostAttach: { stillRunning: "forever" } },
    });
    const ac = new AbortController();
    abortWhileWaiting(rec, ac, undefined);

    const err = await d.runContainer(ac.signal, lostSpec).then(
      () => undefined,
      (e: unknown) => e,
    );

    assert.ok(err instanceof ContainerInterrupted, String(err));
    assert.match(err.message, /context canceled/);
    assert.ok(rec.lines().some((l) => l.startsWith("stop ")));
    rec.assertNothingLeft();
  },
);

test("the secrets of a proxy value are the value, its userinfo and the password, written and decoded", () => {
  assert.deepEqual(
    proxySecrets("http://builder:sk_prod_a%2Fb@proxy.example.test:3128/x@y"),
    [
      "http://builder:sk_prod_a%2Fb@proxy.example.test:3128/x@y",
      "builder:sk_prod_a%2Fb",
      "sk_prod_a%2Fb",
      "sk_prod_a/b",
    ],
  );
  // A token in place of the user name, and a value without a scheme.
  assert.deepEqual(proxySecrets("https://sk_prod_tok@proxy.example.test"), [
    "https://sk_prod_tok@proxy.example.test",
    "sk_prod_tok",
  ]);
  assert.deepEqual(proxySecrets("u:sk_prod_pw@proxy.example.test:3128"), [
    "u:sk_prod_pw@proxy.example.test:3128",
    "u:sk_prod_pw",
    "sk_prod_pw",
  ]);
  // No userinfo: only the value; an @ after the authority is not userinfo.
  assert.deepEqual(proxySecrets("http://proxy.example.test:3128/a@b"), [
    "http://proxy.example.test:3128/a@b",
  ]);
  assert.deepEqual(proxySecrets(""), []);
});

test("the Driver names the proxy variables but not NO_PROXY as secrets", () => {
  const d = new Driver("docker", [
    "PATH=/bin",
    "HTTPS_PROXY=http://u:sk_prod_pw@p.example.test:3128",
    "NO_PROXY=localhost,.example.test",
  ]);
  assert.deepEqual(d.secretValues(), [
    "http://u:sk_prod_pw@p.example.test:3128",
    "u:sk_prod_pw",
    "sk_prod_pw",
  ]);
  assert.deepEqual(new Driver("docker", undefined).secretValues(), []);
});
