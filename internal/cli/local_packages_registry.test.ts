import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import {
  reasonOf,
  standInRun,
  type StandInRun,
} from "./standin_run.testutil.ts";

// Seam A with the stand-in docker: the registry step never asks about a local
// package of the project (spec 19, finding X2). The project
// local-file-dependency has two local `file:` dependencies, `shared-lib` and
// `dev-tool`, next to the registry package `is-odd` and its dependency
// `is-number`.

/** registryAnswer is what the registry-data helper prints for the two registry packages. */
const registryAnswer = JSON.stringify({
  fetched_at: "2026-11-01T10:00:00Z",
  packages: [
    {
      name: "is-number",
      status: "ok",
      registry: "registry.npmjs.org",
      http_status: 200,
      error: "",
      latest: "7.0.0",
      latest_deprecated: "",
      versions: { "6.0.0": { deprecated: "", published: "" } },
    },
    {
      name: "is-odd",
      status: "ok",
      registry: "registry.npmjs.org",
      http_status: 200,
      error: "",
      latest: "3.0.1",
      latest_deprecated: "",
      versions: {
        "3.0.1": { deprecated: "", published: "2020-01-01T00:00:00Z" },
      },
    },
  ],
});

async function run(t: Parameters<typeof copyProject>[0]): Promise<StandInRun> {
  const original = copyProject(t, "local-file-dependency");
  return standInRun(
    t,
    ["test", original, "--only", "deps.deprecated,deps.outdated"],
    {
      containers: [
        { match: { name: "registry-c-0002" }, stdout: registryAnswer },
      ],
    },
  );
}

function asked(r: StandInRun): string[] {
  const inputs = r.docker.copiedIn("registry-", "/registry/input.json");
  assert.equal(inputs.size, 1, "one registry step per package");
  const doc = JSON.parse([...inputs.values()][0] ?? "") as {
    packages: { name: string }[];
  };
  return doc.packages.map((p) => p.name);
}

/** unknownCount is the value of the Metric registry_unknown of a Check. */
function unknownCount(
  r: StandInRun,
  checkID: string,
): number | null | undefined {
  const raw = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as {
    metrics: { check_id: string; name: string; value: number | null }[];
  };
  return raw.metrics.find(
    (m) => m.check_id === checkID && m.name === "registry_unknown",
  )?.value;
}

test("the registry step is asked about the registry packages only, never about a local package", async (t) => {
  const r = await run(t);

  assert.deepEqual(asked(r), ["is-number", "is-odd"]);
});

test("a folder entry that carries its package name is not asked about either", async (t) => {
  const original = copyProject(t, "local-file-dependency");
  const file = join(original, "package-lock.json");
  const lock = readFileSync(file, "utf8")
    .replace(
      '"libs/shared-lib": {',
      '"libs/shared-lib": {\n      "name": "shared-lib",',
    )
    .replace(
      '"tools/dev-tool": {',
      '"tools/dev-tool": {\n      "name": "dev-tool",',
    );
  assert.equal(lock.split('"name": "shared-lib"').length, 2);
  writeFileSync(file, lock);

  const r = await standInRun(
    t,
    ["test", original, "--only", "deps.deprecated,deps.outdated"],
    {
      containers: [
        { match: { name: "registry-c-0002" }, stdout: registryAnswer },
      ],
    },
  );

  assert.deepEqual(asked(r), ["is-number", "is-odd"]);
  assert.equal(unknownCount(r, "deps.deprecated"), 0);
  assert.equal(unknownCount(r, "deps.outdated"), 0);
});

test("deps.deprecated and deps.outdated do not list a local package as unknown", async (t) => {
  const r = await run(t);

  for (const id of ["deps.deprecated", "deps.outdated"]) {
    const c = r.report.checks.find((e) => e.check_id === id);
    assert.equal(c?.status, "completed", `${id}: ${reasonOf(r, id)}`);
    assert.equal(unknownCount(r, id), 0, id);
  }
  assert.deepEqual(
    r.report.limitations.filter(
      (l) => l.reason_code === "registry_unknown_packages",
    ),
    [],
  );
});

test("the artifact of deps.outdated has a row for the registry dependency and none for a local one", async (t) => {
  const r = await run(t);

  const file = join(
    r.reportDir,
    "artifacts",
    "deps.outdated",
    "C-0002-dependencies.json",
  );
  const doc = JSON.parse(readFileSync(file, "utf8")) as {
    dependencies: { name: string }[];
  };
  assert.deepEqual(
    doc.dependencies.map((d) => d.name),
    ["is-odd"],
  );
});
