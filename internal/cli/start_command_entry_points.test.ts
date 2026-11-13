// Seam A with the stand-in docker (spec checks-find-what-they-say, ticket 12,
// finding Q7): modules.cycles takes the production entry points from the start
// commands of the package, behind Node options and wrappers, and names every
// start command that did not resolve.
//
// The stand-in answers the cruise container with what dependency-cruiser would
// print for the made-up project: the test states the violations and the import
// edges, and the Check decides from the entry points which of them count.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { entryPointsUnknown, ruleFindings } from "./graph.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import type { Full } from "./suites.testutil.ts";
import { writeFiles } from "../testkit/fs.testutil.ts";

const mocha = "node_modules/mocha/index.js";

/** cruiseOutput is the text the cruise container prints for a project. */
function cruiseOutput(
  devImports: string[],
  edges: Record<string, string[]>,
): string {
  return JSON.stringify({
    version: "18.7.0",
    total_cruised: 4,
    violations: devImports.map((from) => ({
      rule: "not-to-dev-dep",
      from,
      to: mocha,
      specifier: "mocha",
      cycle: [],
    })),
    unresolved: [],
    edges,
  });
}

/** runCycles runs modules.cycles on dir with the cruise output stated. */
async function runCycles(
  t: TestContext,
  dir: string,
  stdout: string,
): Promise<Full> {
  const r = await standInRun(
    t,
    ["test", dir, "--only", "package.install,modules.cycles"],
    { containers: [{ match: { cmd: "/jspf/depcruise.js" }, stdout }] },
  );
  assert.notEqual(r.reportDir, "", r.stderr);
  const s = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
  const e = s.checks.find((c) => c.check_id === "modules.cycles");
  assert.equal(
    e?.status,
    "completed",
    `${e?.reason_code ?? ""}: ${e?.reason ?? ""}`,
  );
  return s;
}

void test("a Node option's value is not the entry file: the start script is read behind --watch-path", async (t) => {
  const dir = copyProject(t, "entry-point-wrappers");
  rmSync(join(dir, "Dockerfile"));
  writeFiles(dir, {
    "package.json":
      '{"name": "entry-point-wrappers", "version": "1.0.0", "private": true, "scripts": {"start": "node --watch-path ./src server.js"}, "devDependencies": {"mocha": "^10.8.2"}}\n',
    "server.js": "require('./lib/boot');\n",
    "lib/boot.js": "require('mocha');\n",
    "dev/generate.js": "require('mocha');\n",
  });

  const s = await runCycles(
    t,
    dir,
    cruiseOutput(["lib/boot.js", "dev/generate.js"], {
      "server.js": ["lib/boot.js"],
    }),
  );

  const found = ruleFindings(
    s,
    "modules.cycles",
    "dev-dependency-in-production",
  );
  assert.deepEqual(
    found.map((f) => f.locations[0]?.path),
    ["lib/boot.js"],
    "dev/generate.js is not reached from server.js, the file the start script runs",
  );
  assert.ok(
    found[0]?.message.startsWith(
      "lib/boot.js, reached from the production entry point `server.js`, imports `mocha`",
    ),
    found[0]?.message,
  );
  assert.equal(entryPointsUnknown(s), undefined);
});

void test("the entry point behind tini in a Dockerfile's CMD is found and its devDependency import is reported", async (t) => {
  const dir = copyProject(t, "entry-point-wrappers");

  const s = await runCycles(t, dir, cruiseOutput(["server.js"], {}));

  const found = ruleFindings(
    s,
    "modules.cycles",
    "dev-dependency-in-production",
  );
  assert.equal(found.length, 1);
  assert.ok(
    found[0]?.message.startsWith(
      "server.js, a production entry point (run by `Dockerfile` through `tini -- node server.js`), imports `mocha`",
    ),
    found[0]?.message,
  );
  assert.equal(entryPointsUnknown(s), undefined);
});

void test("a start command that does not resolve is named even when another one does", async (t) => {
  const dir = copyProject(t, "entry-point-wrappers");
  writeFiles(dir, {
    Dockerfile:
      'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\n\nCMD ["tini", "--", "node", "./missing.js"]\n',
    "package.json":
      '{"name": "entry-point-wrappers", "version": "1.0.0", "private": true, "scripts": {\n    "start": "node server.js"\n  }, "devDependencies": {"mocha": "^10.8.2"}}\n',
  });

  const s = await runCycles(t, dir, cruiseOutput(["server.js"], {}));

  const found = ruleFindings(
    s,
    "modules.cycles",
    "dev-dependency-in-production",
  );
  assert.ok(
    found[0]?.message.startsWith("server.js, a production entry point,"),
    "server.js is an entry point: the start script resolves",
  );
  const lim = entryPointsUnknown(s);
  assert.ok(lim, "the Limitation is there although an entry point was found");
  assert.equal(lim.path, "package.json");
  assert.equal(
    lim.message,
    "These start commands did not resolve to a file of the project, so what only they start is not a production entry point: `tini -- node ./missing.js` (Dockerfile:5).",
  );
});
