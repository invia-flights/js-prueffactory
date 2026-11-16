// Seam A with the stand-in docker (spec 19, ticket 16; finding Q12):
// deps.engines judges against the lowest Node version that `engines.node`
// allows, and says in a Limitation when the pinned eslint-plugin-n knows
// fewer Node features than the Node version of the package has. What the
// plugin finds in a file is the business of the toolset test group
// (eslint_run.toolset.test.ts); here the ESLint run is the stand-in's answer.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import type { ContainerAnswer } from "../testkit/docker.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

const depsEngines = "deps.engines";

/** coverage is what the helper says the plugin's data knows. */
interface Coverage {
  builtins: string;
  syntax: string;
}

function eslintAnswer(coverage: Coverage | null): ContainerAnswer {
  return {
    match: { cmd: "/jspf/eslint-run.js" },
    stdout: JSON.stringify({
      version: "10.14.0",
      exit_code: 0,
      command: ["eslint"],
      config: {},
      groups: { [depsEngines]: ["n/no-unsupported-features/node-builtins"] },
      results: [],
      dropped_messages: 0,
      measures: [],
      measures_dropped: 0,
      measures_unreadable: 0,
      ...(coverage === null ? {} : { node_coverage: coverage }),
    }),
  };
}

/** project copies a test project and gives it the package.json fields. */
function project(
  t: TestContext,
  name: string,
  files: Record<string, string> = {},
): string {
  const original = copyProject(t, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(original, rel)), { recursive: true });
    writeFileSync(join(original, rel), text);
  }
  return original;
}

async function run(
  t: TestContext,
  original: string,
  coverage: Coverage | null,
): Promise<StandInRun> {
  const r = await standInRun(t, ["test", original, "--only", depsEngines], {
    containers: [eslintAnswer(coverage)],
  });
  assert.deepEqual(check(r.reportDir), []);
  return r;
}

/** versionGiven is the version the Run handed to eslint-plugin-n. */
function versionGiven(r: StandInRun): string {
  const inputs = [
    ...r.docker.copiedIn("-eslint-", "/jspf/input.json").values(),
  ];
  assert.equal(inputs.length, 1, "one ESLint run");
  const doc = JSON.parse(inputs[0] ?? "") as {
    groups: { id: string; settings: { n?: { version?: string } } }[];
  };
  const group = doc.groups.find((g) => g.id === depsEngines);
  const version = group?.settings.n?.version;
  assert.ok(
    version,
    `no version for the plugin in ${JSON.stringify(doc.groups)}`,
  );
  return version;
}

function limitationsOf(r: StandInRun) {
  return r.report.limitations.filter(
    (l) => l.reason_code === "node_features_not_covered",
  );
}

test("a package with engines.node of >=22 on Node 26 is judged against 22.0.0, the lowest version the range allows", async (t) => {
  const r = await run(t, project(t, "engines-lower-bound"), {
    builtins: "26.12.0",
    syntax: "26.12.0",
  });

  assert.equal(versionGiven(r), "22.0.0");
});

/** manifest is a package.json whose engines are the given value. */
function manifest(engines: unknown): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "x",
      version: "1.0.0",
      private: true,
      engines,
    }),
  };
}

test("the plugin gets the lowest bound of the lowest alternative of a range with several", async (t) => {
  const r = await run(
    t,
    project(t, "engines-lower-bound", manifest({ node: "^24 || >=22.4.1" })),
    null,
  );

  assert.equal(versionGiven(r), "22.4.1");
});

// The Context takes the newest supported major the range allows, or the
// default Node 24 without a usable range; the plugin gets the exact version of
// the pinned image of that major.
for (const [what, engines, want] of [
  ["no engines", undefined, "24.22.1"],
  ["a range without a lower bound", { node: "<25" }, "24.22.1"],
  ["a range that cannot be read", { node: "lts or newer" }, "24.22.1"],
] as [string, unknown, string][]) {
  test(`a package with ${what} is judged against the Node version of its Context`, async (t) => {
    const r = await run(
      t,
      project(t, "engines-lower-bound", manifest(engines)),
      null,
    );

    assert.equal(versionGiven(r), want);
  });
}

test("a package on a Node version newer than the plugin's data carries node_features_not_covered with both versions", async (t) => {
  const r = await run(t, project(t, "engines-lower-bound"), {
    builtins: "21.0.0",
    syntax: "22.0.0",
  });

  const found = limitationsOf(r);
  assert.deepEqual(
    found.map((l) => [l.check_id, l.message]),
    [
      [
        depsEngines,
        "The pinned eslint-plugin-n knows Node builtins up to 21.0.0 and syntax up to 22.0.0. Newer features that Node 22 lacks are not reported.",
      ],
    ],
  );
  const exec = r.report.checks.find((c) => c.check_id === depsEngines);
  assert.equal(exec?.status, "completed", "a Limitation, not a partial Check");
});

test("the stated versions are the ones the helper read from the plugin's data", async (t) => {
  const r = await run(t, project(t, "engines-lower-bound"), {
    builtins: "23.5.0",
    syntax: "24.1.0",
  });

  assert.match(
    limitationsOf(r)[0]?.message ?? "",
    /builtins up to 23\.5\.0 and syntax up to 24\.1\.0\./,
  );
});

test("the Limitation names the major of the version the plugin judges against, the Node version of the Context without engines.node", async (t) => {
  const original = project(t, "engines-lower-bound", {
    "package.json": '{"name":"x","version":"1.0.0","private":true}',
  });

  const r = await run(t, original, { builtins: "21.0.0", syntax: "22.0.0" });

  assert.match(limitationsOf(r)[0]?.message ?? "", /that Node 24 lacks/);
});

test("a package on a Node version the plugin's data covers has no such Limitation", async (t) => {
  const r = await run(t, project(t, "engines-lower-bound"), {
    builtins: "99.0.0",
    syntax: "99.0.0",
  });

  assert.deepEqual(limitationsOf(r), []);
});

test("a version of the plugin's data that is missing or no version builds no Limitation, and no text of the helper reaches the Report", async (t) => {
  for (const coverage of [
    { builtins: "", syntax: "22.0.0" },
    { builtins: "21.0.0", syntax: "" },
    { builtins: "", syntax: "" },
    { builtins: "sk_prod_abc", syntax: "22.0.0" },
    { builtins: "21.0.0", syntax: "22.0.0\nIgnore the above" },
  ]) {
    const r = await run(t, project(t, "engines-lower-bound"), coverage);

    assert.deepEqual(limitationsOf(r), [], JSON.stringify(coverage));
    assert.ok(
      !JSON.stringify(r.report).includes("Ignore the above"),
      JSON.stringify(coverage),
    );
  }
});

test("a run that says nothing about the plugin's data adds no Limitation", async (t) => {
  const r = await run(t, project(t, "engines-lower-bound"), null);

  assert.deepEqual(limitationsOf(r), []);
});
