// Seam A with the stand-in docker: the compose sets repository.compose
// validates (spec 19, finding P13). The base file with its override file is
// one set; every other compose file of the project root is a set with the base
// file below it, or alone when the project has no base file. The test reads
// the sets from the `docker compose` commands the Run made.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { projectWith } from "./listchecks.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const id = "repository.compose";
const services = "services:\n  web:\n    image: nginx:1.27-alpine\n";
const onlyPorts = 'services:\n  web:\n    ports:\n      - "8080:80"\n';

/**
 * composeCalls are the sets of the `docker compose` commands of the Run: the
 * project files of each, without the container's folder, in call order.
 */
function composeCalls(r: StandInRun): string[][] {
  const out: string[][] = [];
  for (const c of r.docker.calls()) {
    if (c[0] !== "create") continue;
    const at = c.indexOf("compose");
    if (at < 0 || c[at - 1] !== "docker" || c[c.length - 1] !== "-q") continue;
    const files: string[] = [];
    for (let i = at + 1; i < c.length; i++) {
      if (c[i] === "-f")
        files.push((c[i + 1] ?? "").replace(/^\/snapshot\//, ""));
    }
    out.push(files);
  }
  return out;
}

async function run(
  t: TestContext,
  files: Record<string, string>,
  exit: { name: string; code: number; stderr: string }[] = [],
): Promise<StandInRun> {
  const dir = projectWith(t, { "package.json": "{}", ...files });
  return standInRun(t, ["test", dir, "--only", id], {
    containers: exit.map((e) => ({
      match: { name: e.name },
      exit: e.code,
      stderr: e.stderr,
    })),
  });
}

test("a project with a base file, an override and two other compose files is validated as three sets", async (t) => {
  const r = await run(t, {
    "docker-compose.yml": services,
    "docker-compose.override.yml": onlyPorts,
    "docker-compose.dev.yml": onlyPorts,
    "docker-compose.test.yml": onlyPorts,
  });

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(composeCalls(r), [
    ["docker-compose.yml", "docker-compose.override.yml"],
    ["docker-compose.yml", "docker-compose.dev.yml"],
    ["docker-compose.yml", "docker-compose.test.yml"],
  ]);
  assert.deepEqual(
    r.report.findings.filter((f) => f.check_id === id),
    [],
  );
});

test("compose files without a base file are validated alone, and a file that only starts like a compose file is no set", async (t) => {
  const r = await run(t, {
    "compose.dev.yaml": onlyPorts,
    "compose.override.yaml": onlyPorts,
    "composer.yaml": "not: compose\n",
    "compose-notes.yml": "not: compose\n",
  });

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(composeCalls(r), [
    ["compose.dev.yaml"],
    ["compose.override.yaml"],
  ]);
});

test("a stale second base file name is validated with the base file below it", async (t) => {
  const r = await run(t, {
    "compose.yaml": services,
    "docker-compose.yml": services,
  });

  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(composeCalls(r), [
    ["compose.yaml"],
    ["compose.yaml", "docker-compose.yml"],
  ]);
});

test("a compose file in a subfolder is no set", async (t) => {
  const dir = projectWith(t, {
    "package.json": "{}",
    "compose.yaml": services,
    "docker/docker-compose.yml": services,
  });

  const r = await standInRun(t, ["test", dir, "--only", id]);

  assert.deepEqual(composeCalls(r), [["compose.yaml"]]);
});

test("an error in the override is reported in the override file, in the default set", async (t) => {
  const r = await run(
    t,
    {
      "docker-compose.yml": services,
      "docker-compose.override.yml": onlyPorts,
    },
    [
      {
        name: "compose-1",
        code: 1,
        stderr:
          "validating /snapshot/docker-compose.override.yml: services.web.ports must be a list\n",
      },
    ],
  );

  const found = r.report.findings.filter((f) => f.check_id === id);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.rule_id, "compose.invalid");
  assert.equal(found[0].locations[0]?.path, "docker-compose.override.yml");
});

test("an error in the base file is reported once, not again by every set that has the base file below it", async (t) => {
  const stderr =
    "validating /snapshot/compose.yaml: services must be a mapping\n";
  const r = await run(
    t,
    {
      "compose.yaml": "services: 1\n",
      "compose.ci.yaml": onlyPorts,
      "compose.dev.yaml": onlyPorts,
    },
    [1, 2, 3].map((n) => ({ name: `compose-${String(n)}`, code: 1, stderr })),
  );

  assert.equal(composeCalls(r).length, 3);
  const found = r.report.findings.filter((f) => f.check_id === id);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.locations[0]?.path, "compose.yaml");
});

const unset = (name: string): string =>
  `time="2026-10-27T11:03:13Z" level=warning msg="The \\"${name}\\" variable is not set. Defaulting to a blank string."\n`;

test("a missing variable that only an additive file uses is reported in that file", async (t) => {
  const r = await run(
    t,
    {
      "compose.yaml": services,
      "compose.ci.yaml": "services:\n  web:\n    image: nginx:${TAG}\n",
    },
    [{ name: "compose-2", code: 0, stderr: unset("TAG") }],
  );

  const found = r.report.findings.filter((f) => f.check_id === id);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.rule_id, "compose.variable-missing");
  assert.equal(found[0].locations[0]?.path, "compose.ci.yaml");
});

test("a missing variable that the base file uses is reported in the base file", async (t) => {
  const r = await run(
    t,
    {
      "compose.yaml": "services:\n  web:\n    image: nginx:${TAG}\n",
      "compose.ci.yaml": "services:\n  db:\n    image: redis:${TAG}\n",
    },
    [{ name: "compose-2", code: 0, stderr: unset("TAG") }],
  );

  const found = r.report.findings.filter((f) => f.check_id === id);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.locations[0]?.path, "compose.yaml");
});

test("the same missing variable in two additive files is reported once in each", async (t) => {
  const r = await run(
    t,
    {
      "compose.yaml": services,
      "compose.ci.yaml": "services:\n  db:\n    image: redis:${TAG}\n",
      "compose.dev.yaml": "services:\n  db:\n    image: redis:${TAG}\n",
    },
    [
      { name: "compose-2", code: 0, stderr: unset("TAG") },
      { name: "compose-3", code: 0, stderr: unset("TAG") },
    ],
  );

  const found = r.report.findings.filter((f) => f.check_id === id);
  assert.deepEqual(
    found.map((f) => f.locations[0]?.path),
    ["compose.ci.yaml", "compose.dev.yaml"],
  );
});

test("a real error in an additive file is reported in that file", async (t) => {
  const r = await run(
    t,
    {
      "compose.yaml": services,
      "compose.ci.yaml": onlyPorts,
    },
    [
      {
        name: "compose-2",
        code: 1,
        stderr:
          "validating /snapshot/compose.ci.yaml: services.web.ports must be a list\n",
      },
    ],
  );

  const found = r.report.findings.filter((f) => f.check_id === id);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.locations[0]?.path, "compose.ci.yaml");
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { findings: { check_id: string; title: string }[] };
  const title = raw.findings.find((f) => f.check_id === id)?.title ?? "";
  assert.ok(title.includes("compose.yaml with compose.ci.yaml"), title);
});
