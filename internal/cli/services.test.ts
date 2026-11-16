import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Limits } from "../limits/limits.ts";
import type { Scenario } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker of the test kit (spec 23, ticket 13; T14,
// D14): how a Run starts the compose Services of a Suite and what the Report
// says when one does not come up. node-test-service has no dependencies, so
// the default scenario is a clean Run, and its one Suite needs an empty Valkey
// under the compose name `redis`. The Docker tests of the same behaviour are
// in services.docker.test.ts.

// The test file the project's one Suite reads, as the reporter would write it.
const testFile = "/work/test/valkey.test.js";
const passingEvents = [
  {
    ev: "found",
    file: testFile,
    title: "ping",
    fullTitle: "ping",
    suitePath: [],
  },
  {
    ev: "result",
    outcome: "passed",
    duration: 1,
    err: null,
    file: testFile,
    title: "ping",
    fullTitle: "ping",
    suitePath: [],
  },
  { ev: "end" },
]
  .map((e) => JSON.stringify(e) + "\n")
  .join("");

/** shortReady makes a Service that never answers fail after a moment. */
const shortReady: Partial<Limits> = { serviceReadyMs: 400, servicePollMs: 20 };

function run(
  t: TestContext,
  scenario: Scenario,
  limits: Partial<Limits> = {},
  extraFiles: Readonly<Record<string, string>> = {},
): Promise<StandInRun> {
  const original = copyProject(t, "node-test-service");
  for (const [name, content] of Object.entries(extraFiles)) {
    writeFileSync(join(original, name), content);
  }
  return standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    scenario,
    { limits },
  );
}

// The parts of report.json that the tests of the Services read.
interface ServiceEntry {
  family: string;
  compose_service: string;
  image: string | null;
  image_digest: string | null;
  declared_image: string;
  compose_file: string;
  other_compose_files: string[];
  context_ids: string[];
  status: string;
  reason: string | null;
}

interface Execution {
  check_id: string;
  context_id: string;
  selected: boolean;
  status: string;
  outcome: string;
  reason_code: string | null;
  reason: string | null;
}

function reportOf(r: StandInRun): {
  checks: Execution[];
  services: ServiceEntry[];
} {
  return JSON.parse(readFileSync(join(r.reportDir, "report.json"), "utf8")) as {
    checks: Execution[];
    services: ServiceEntry[];
  };
}

function suiteOf(r: StandInRun): Execution {
  const e = reportOf(r).checks.filter(
    (c) => c.check_id === "tests.existing" && c.selected,
  );
  assert.equal(e.length, 1, "one tests.existing execution");
  assert.ok(e[0] !== undefined);
  return e[0];
}

function servicesOf(r: StandInRun): ServiceEntry[] {
  return reportOf(r).services;
}

/** serviceContainer is the name of the Service container the Run created. */
function serviceContainers(r: StandInRun): string[] {
  return r.docker.created().containers.filter((n) => n.endsWith("-redis"));
}

/**
 * assertServiceGone: the Service container (unless container is false, for a
 * Run in which the daemon refused to create it) and the network of the
 * Suite's Services are removed by the Suite itself when it ends, the container
 * first, and not only by the sweep at the end of the Run, which removes
 * whatever carries the Run's label.
 */
function assertServiceGone(r: StandInRun, container = true): void {
  const lines = r.docker.lines();
  const sweep = lines.findIndex((l) =>
    l.startsWith("network ls --filter label=js-prueffactory.run-id="),
  );
  assert.ok(sweep >= 0, "the Run did not sweep its resources");
  const made = r.docker.created();
  const own = made.networks.filter((n) => n.includes("-svc-"));
  assert.equal(own.length, 1, `one Service network in ${made.networks.join()}`);
  const network = lines.indexOf(`network rm ${own[0] ?? ""}`);
  assert.ok(
    network >= 0,
    "the Suite never removed the network of its Services",
  );
  assert.ok(network < sweep, "the network went only with the sweep of the Run");
  if (container) {
    assert.equal(serviceContainers(r).length, 1);
    const service = lines.indexOf(
      `rm --force --volumes ${serviceContainers(r)[0] ?? ""}`,
    );
    // A network with a container on it cannot be removed, so the Service goes
    // first.
    assert.ok(
      service >= 0 && service < network,
      "the Service was not removed before its network",
    );
  }
  r.docker.assertNothingLeft();
}

test("a Service that starts and answers its probe is shown as started, and its Suite runs and passes", async (t) => {
  const r = await run(t, {
    containers: [
      {
        match: { name: "events-c-0002" },
        files: { "/jspf-out/events.jsonl": passingEvents },
      },
    ],
  });

  assert.equal(r.code, 0, r.stderr);
  const suite = suiteOf(r);
  assert.equal(suite.status, "completed");
  assert.equal(suite.outcome, "passed");
  assert.deepEqual(servicesOf(r), [
    {
      family: "valkey",
      compose_service: "redis",
      image: "valkey/valkey:8.1-alpine",
      image_digest:
        "sha256:081c2f5cb575efc901aa80ff9cdbd1ec6a301682fd35e1ebb4b0990a4a4a8507",
      declared_image: "valkey/valkey:8.1-alpine",
      compose_file: "docker-compose.yml",
      other_compose_files: [],
      context_ids: [suite.context_id],
      status: "started",
      reason: null,
    },
  ]);
  // The order of the calls: the Service is created and started, probed with
  // the family's own probe, and only then does the Suite's container start.
  const lines = r.docker.lines();
  const at = (pattern: RegExp): number =>
    lines.findIndex((l) => pattern.test(l));
  const created = at(/^create .*-svc-c-0002-redis /);
  const started = at(/^start jspf-\S+-svc-c-0002-redis$/);
  const probed = at(
    /^exec jspf-\S+-svc-c-0002-redis sh -c valkey-cli -h 127\.0\.0\.1 ping \| grep -q -e PONG -e NOAUTH$/,
  );
  const suiteCreated = at(/^create .*-tests-c-0002 /);
  assert.ok(created >= 0 && created < started, lines.join("\n"));
  assert.ok(started < probed, lines.join("\n"));
  assert.ok(probed < suiteCreated, lines.join("\n"));
  assertServiceGone(r);
});

// Spec 19, finding G7: the base file decides, its override file layers over it,
// and a file that only adds starts the Services the base pair lacks. The Report
// names the file that decides for every Service and the other files that also
// define it, and a compose-named file that contributed nothing in the
// Limitation compose_files_not_used.
test("the Report names the deciding compose file of each Service, and a file that contributed nothing", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        {
          match: { name: "events-c-0002" },
          files: { "/jspf-out/events.jsonl": passingEvents },
        },
      ],
    },
    {},
    {
      // The base file is the project's docker-compose.yml, which defines
      // redis. This file only adds: its own redis changes nothing, its cache
      // is a Service of the Run.
      "docker-compose.test.yml":
        "services:\n  cache:\n    image: redis:7\n  redis:\n    image: redis:6\n",
      // A file that only starts with "compose" is no compose file.
      "composer.yaml": "services:\n  stray:\n    image: redis:7\n",
      "compose-notes.yml": "services: [this is: not valid",
    },
  );

  assert.equal(r.code, 0, r.stderr);
  const services = servicesOf(r);
  assert.deepEqual(
    services.map((s) => [
      s.compose_service,
      s.compose_file,
      s.other_compose_files,
      s.declared_image,
    ]),
    [
      ["cache", "docker-compose.test.yml", [], "redis:7"],
      [
        "redis",
        "docker-compose.yml",
        ["docker-compose.test.yml"],
        "valkey/valkey:8.1-alpine",
      ],
    ],
  );
  // The Service only the second file defines is a container of the Run.
  assert.ok(
    r.docker.created().containers.some((n) => n.endsWith("-cache")),
    r.docker.created().containers.join(),
  );
  const limits = (
    JSON.parse(readFileSync(join(r.reportDir, "report.json"), "utf8")) as {
      limitations: { reason_code: string; path: string | null }[];
    }
  ).limitations.filter((l) =>
    ["compose_files_not_used", "compose_file_unreadable"].includes(
      l.reason_code,
    ),
  );
  assert.deepEqual(limits, [], "the second file added cache, so it is used");
  const md = readFileSync(join(r.reportDir, "report.md"), "utf8");
  assert.ok(
    md.includes("compose file `docker-compose.test.yml`"),
    "report.md names the file of cache",
  );
  assert.ok(
    md.includes("also defined in `docker-compose.test.yml`"),
    "report.md names the other file of redis",
  );
});

test("a compose file that adds no Service is named in the Limitation compose_files_not_used", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        {
          match: { name: "events-c-0002" },
          files: { "/jspf-out/events.jsonl": passingEvents },
        },
      ],
    },
    {},
    {
      "compose.yaml":
        "services:\n  redis:\n    image: valkey/valkey:8.1-alpine\n",
    },
  );

  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as {
    limitations: {
      reason_code: string;
      path: string | null;
      message: string;
    }[];
  };
  const unused = report.limitations.filter(
    (l) => l.reason_code === "compose_files_not_used",
  );
  // compose.yaml is now the base file, so docker-compose.yml is the stale one.
  assert.equal(unused.length, 1, JSON.stringify(unused));
  assert.equal(unused[0]?.path, "docker-compose.yml");
  assert.ok(
    unused[0].message.includes("compose.yaml as the base file"),
    unused[0].message,
  );
});

test("the Service container gets 1 CPU and 1024 MB, where a Suite container gets 2 CPUs and 4096 MB", async (t) => {
  const r = await run(t, {
    containers: [
      {
        match: { name: "events-c-0002" },
        files: { "/jspf-out/events.jsonl": passingEvents },
      },
    ],
  });

  const lines = r.docker.lines();
  const service = lines.find((l) => /^create .*-svc-c-0002-redis /.test(l));
  assert.ok(service !== undefined, lines.join("\n"));
  assert.match(service, / --cpus 1 --memory 1024m /);
  const suite = lines.find((l) => /^create .*-tests-c-0002 /.test(l));
  assert.ok(suite !== undefined, lines.join("\n"));
  assert.match(suite, / --cpus 2 --memory 4096m /);
});

// The test's own timeout is what shows that the limit bounds the wait: a
// Run that waited for the default limit of a minute would not end in time.
test(
  "a Service that never passes its probe within the limit ends its Suite as an infrastructure error and is removed",
  { timeout: 45_000 },
  async (t) => {
    const r = await run(
      t,
      {
        calls: [{ match: "exec *", exit: 1 }],
        containers: [
          { match: { name: "svc-c-0002-redis" }, stdout: "Ready to accept?\n" },
        ],
      },
      shortReady,
    );

    assert.equal(r.code, 2, r.stderr);
    const suite = suiteOf(r);
    assert.equal(suite.status, "infrastructure_error");
    assert.equal(suite.reason_code, "service_not_ready");
    const why =
      "did not pass its probe (sh -c valkey-cli -h 127.0.0.1 ping | grep -q -e PONG -e NOAUTH) within 400ms: Ready to accept?";
    assert.equal(suite.reason, `Service redis (valkey) ${why}`);
    const redis = servicesOf(r).find((s) => s.compose_service === "redis");
    assert.deepEqual(redis, {
      family: "valkey",
      compose_service: "redis",
      image: "valkey/valkey:8.1-alpine",
      image_digest:
        "sha256:081c2f5cb575efc901aa80ff9cdbd1ec6a301682fd35e1ebb4b0990a4a4a8507",
      declared_image: "valkey/valkey:8.1-alpine",
      compose_file: "docker-compose.yml",
      other_compose_files: [],
      context_ids: [suite.context_id],
      status: "infrastructure_error",
      reason: why,
    });
    // The Suite's own container never started.
    assert.equal(
      r.docker.created().containers.filter((n) => n.endsWith("-tests-c-0002"))
        .length,
      0,
    );
    assertServiceGone(r);
  },
);

test("a Service that exits before it answers ends its Suite at once, with the tail of its log", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        {
          match: { name: "svc-c-0002-redis" },
          exit: 1,
          stderr: "FATAL: password required\n",
        },
      ],
    },
    // A Service that has exited is not waited for, so the limit does not matter.
    { serviceReadyMs: 10_000, servicePollMs: 20 },
  );

  assert.equal(r.code, 2, r.stderr);
  const suite = suiteOf(r);
  assert.equal(suite.status, "infrastructure_error");
  assert.equal(suite.reason_code, "service_not_ready");
  const why = "exited before it answered: FATAL: password required";
  assert.equal(suite.reason, `Service redis (valkey) ${why}`);
  const redis = servicesOf(r).find((s) => s.compose_service === "redis");
  assert.equal(redis?.status, "infrastructure_error");
  assert.equal(redis.reason, why);
  assert.equal(redis.image, "valkey/valkey:8.1-alpine");
  // It was never probed: the exit was seen first.
  assert.equal(r.docker.lines().filter((l) => l.startsWith("exec ")).length, 0);
  assertServiceGone(r);
});

// A Service image that the daemon does not have and the registry does not give.
const imageMissing: Scenario = {
  calls: [
    { match: "image inspect *valkey/valkey@*", exit: 1 },
    {
      match: "pull --quiet valkey/valkey@*",
      exit: 1,
      stderr: "Error response from daemon: manifest unknown\n",
    },
  ],
};

// The image was there for the Preparation and is gone when the Service is
// created, for example because something pruned the images in between.
const imageGoneAtCreate: Scenario = {
  calls: [
    {
      match: "create *-svc-c-0002-redis *",
      exit: 1,
      stderr: "Error response from daemon: No such image: valkey/valkey\n",
    },
  ],
};

test("a Service image that cannot be pulled ends its Suite like a Service that could not start, and the cause names the pull", async (t) => {
  const r = await run(t, imageMissing);

  assert.equal(r.code, 2, r.stderr);
  const suite = suiteOf(r);
  assert.equal(suite.status, "infrastructure_error");
  assert.equal(suite.reason_code, "docker_error");
  assert.match(
    suite.reason ?? "",
    /^the image valkey\/valkey@sha256:081c2f5c\w+ could not be pulled$/,
  );
  // The progress line names the kind of answer in the tool's words; the
  // registry's own line does not reach stderr.
  assert.match(
    r.stderr,
    /image valkey\/valkey@\S+ could not be pulled \(the registry says that the image does not exist or that access is denied\)/,
  );
  assert.doesNotMatch(r.stderr, /manifest unknown/);
  // No Service container was made; the network of the Services was and is removed.
  assert.deepEqual(serviceContainers(r), []);
  assertServiceGone(r, false);
});

test("a Service container that the daemon cannot create ends its Suite as an infrastructure error and its network is removed", async (t) => {
  const r = await run(t, imageGoneAtCreate);

  assert.equal(r.code, 2, r.stderr);
  const suite = suiteOf(r);
  assert.equal(suite.status, "infrastructure_error");
  assert.equal(suite.reason_code, "docker_error");
  assert.equal(
    suite.reason,
    "creating the container failed (exit 1): Error response from daemon: No such image: valkey/valkey",
  );
  // The Suite's own container never started; the network of the Services was
  // made and is removed.
  assert.equal(
    r.docker.created().containers.filter((n) => n.endsWith("-tests-c-0002"))
      .length,
    0,
  );
  assertServiceGone(r, false);
});

// What the Report says about the Service itself when it could not come up is
// wrong in both cases: the Services entry says "no test suite ran in this Run,
// so the Service was not needed", next to a Suite that ended because of the
// Service. No spec owns this yet (a finding of ticket 13); the test states
// what the entry should say, and is a todo until a spec fixes it.
for (const [name, scenario, why] of [
  ["cannot be pulled", imageMissing, /manifest unknown/],
  ["cannot be created", imageGoneAtCreate, /No such image: valkey\/valkey/],
] as const) {
  test(
    `the Services entry of a Service whose image ${name} says that it could not come up`,
    {
      todo: "no spec yet (ticket 13 finding): the entry says the Service was not needed",
    },
    async (t) => {
      const r = await run(t, scenario);

      const redis = servicesOf(r).find((s) => s.compose_service === "redis");
      assert.equal(redis?.status, "infrastructure_error");
      assert.match(redis.reason ?? "", why);
      assert.doesNotMatch(redis.reason ?? "", /was not needed/);
    },
  );
}

// Spec 19, finding G11: the Run does not follow `include`, `extends`,
// `env_file` and `profiles`, and the Report names each service with its keys.
// A service with `profiles` still starts, because tests usually need it.
test("the Report names the compose keys the Run does not follow, and a Service with profiles is started", async (t) => {
  const r = await run(
    t,
    {
      containers: [
        {
          match: { name: "events-c-0002" },
          files: { "/jspf-out/events.jsonl": passingEvents },
        },
      ],
    },
    {},
    {
      "compose.yaml": [
        "include:",
        "  - shared.yaml",
        "services:",
        "  redis:",
        "    image: valkey/valkey:8.1-alpine",
        "    profiles: [test]",
        "    env_file: .env.redis",
        "  app:",
        "    build: .",
        "    extends:",
        "      file: base.yaml",
        "      service: app",
        "",
      ].join("\n"),
    },
  );

  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as {
    limitations: {
      reason_code: string;
      check_id: string | null;
      path: string | null;
      message: string;
    }[];
  };
  const found = report.limitations
    .filter((l) => l.reason_code === "compose_keys_not_followed")
    .map((l) => [l.path, l.check_id, l.message]);
  assert.deepEqual(found, [
    [
      "compose.yaml",
      null,
      "The compose file compose.yaml has a top-level `include`, which the Run does not follow: the Services of the included files are missing from this Run.",
    ],
    [
      "compose.yaml",
      null,
      "The compose service app uses `extends`, which the Run does not follow: what the service extends is not merged into it.",
    ],
    [
      "compose.yaml",
      null,
      "The compose service redis uses `env_file`, `profiles`, which the Run does not follow: the variables of its env_file are not added to its environment; the service counts as if its profile were active.",
    ],
  ]);
  // The Service with profiles is a container of the Run.
  assert.ok(
    r.docker.created().containers.some((n) => n.endsWith("-redis")),
    r.docker.created().containers.join(),
  );
});
