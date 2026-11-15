// Seam A with the stand-in docker (spec checks-find-what-they-say, ticket 13,
// finding Q7): modules.cycles takes the production entry points also from the
// `command` and `entrypoint` of a compose service that builds the package's
// folder, from the lines of a `Procfile`, from the apps of a JSON or YAML pm2
// file, and it looks a relative path of a Dockerfile command up in the package
// that the last WORKDIR names.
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
function cruiseOutput(devImports: string[]): string {
  return JSON.stringify({
    version: "18.7.0",
    total_cruised: devImports.length,
    violations: devImports.map((from) => ({
      rule: "not-to-dev-dep",
      from,
      to: mocha,
      specifier: "mocha",
      cycle: [],
    })),
    unresolved: [],
    edges: {},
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

/** devImportFiles are the files that the Report says import a devDependency in production code, in the order of the Report. */
function devImportFiles(s: Full): (string | undefined)[] {
  return ruleFindings(s, "modules.cycles", "dev-dependency-in-production").map(
    (f) => f.locations[0]?.path,
  );
}

void test("the only start command of a package is the command of a compose service that builds its folder", async (t) => {
  const dir = copyProject(t, "entry-point-compose");

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  assert.deepEqual(
    devImportFiles(s),
    ["server.js"],
    "tools.js is not reached from server.js, the file the compose command runs",
  );
  const found = ruleFindings(
    s,
    "modules.cycles",
    "dev-dependency-in-production",
  );
  assert.ok(
    found[0]?.message.includes("`compose.yaml` through `node server.js`"),
    found[0]?.message,
  );
  assert.equal(entryPointsUnknown(s), undefined);
});

/** serverFiles are the two files of a package that start with a devDependency import: the entry point and a tool nothing starts. */
const serverFiles = {
  "server.js": "require('mocha');\n",
  "tools.js": "require('mocha');\n",
};

/** pkgJSON is the package.json of the made-up packages. */
const pkgJSON = (name: string, extra = ""): string =>
  `{"name": "${name}", "version": "1.0.0", "private": true${extra}, "devDependencies": {"mocha": "^10.8.2"}}\n`;

/**
 * plainProject is the project entry-point-compose without its compose file and
 * Dockerfile, with the files stated added: a package whose only start command
 * is the one the test writes.
 */
function plainProject(t: TestContext, files: Record<string, string>): string {
  const dir = copyProject(t, "entry-point-compose");
  rmSync(join(dir, "compose.yaml"));
  rmSync(join(dir, "Dockerfile"));
  writeFiles(dir, { ...serverFiles, ...files });
  return dir;
}

const sources: [name: string, files: Record<string, string>, via: string][] = [
  [
    "a compose entrypoint in list form",
    {
      "compose.yaml":
        'services:\n  web:\n    build: .\n    entrypoint: ["node", "server.js"]\n',
    },
    "compose.yaml",
  ],
  [
    "a compose entrypoint and a command that the container joins",
    {
      "compose.yaml":
        'services:\n  web:\n    build:\n      context: ./\n    entrypoint: ["node"]\n    command: ["server.js"]\n',
    },
    "compose.yaml",
  ],
  [
    "a Procfile line",
    { Procfile: "release: echo migrated\nweb: node server.js\n" },
    "Procfile",
  ],
  [
    "a JSON pm2 file that the Dockerfile starts",
    {
      Dockerfile:
        'FROM node:22\nWORKDIR /app\nCMD ["pm2-runtime", "start", "pm2.json"]\n',
      "pm2.json":
        '{"apps": [{"name": "web", "script": "./server.js"}, {"name": "gone", "script": "missing.js"}]}',
    },
    "Dockerfile",
  ],
  [
    "a YAML pm2 file with two apps that the start script starts",
    {
      "package.json": pkgJSON(
        "entry-point-compose",
        ', "scripts": {"start": "pm2-runtime start ecosystem.yaml"}',
      ),
      "ecosystem.yaml":
        "apps:\n  - name: web\n    script: ./server.js\n  - name: tools\n    script: ./tools.js\n",
    },
    "package.json",
  ],
];

for (const [name, files, via] of sources) {
  void test(`${name} gives the entry points of the package`, async (t) => {
    const dir = plainProject(t, files);
    const both = name.includes("two apps");

    const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

    assert.deepEqual(
      devImportFiles(s),
      both ? ["server.js", "tools.js"] : ["server.js"],
      "only what the start command reaches counts as production code",
    );
    const found = ruleFindings(
      s,
      "modules.cycles",
      "dev-dependency-in-production",
    );
    assert.ok(
      found[0]?.message.includes(
        via === "package.json" ? "production entry point," : `\`${via}\``,
      ),
      found[0]?.message,
    );
  });
}

void test("a compose service that builds another folder or only names an image gives the package no entry point", async (t) => {
  const dir = plainProject(t, {
    "compose.yaml":
      "services:\n  api:\n    build: ./other\n    command: node server.js\n" +
      "  cache:\n    image: node:22\n    command: node server.js\n",
  });

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  assert.deepEqual(devImportFiles(s), ["server.js", "tools.js"]);
  assert.ok(
    entryPointsUnknown(s)?.message.startsWith(
      "No production entry point of this package was found",
    ),
  );
});

void test("a relative path of a Dockerfile command is looked up in the package that the WORKDIR names", async (t) => {
  const dir = plainProject(t, {});
  const lock = readFileSync(join(dir, "package-lock.json"), "utf8");
  for (const f of [
    "package.json",
    "package-lock.json",
    "server.js",
    "tools.js",
  ]) {
    rmSync(join(dir, f));
  }
  writeFiles(dir, {
    Dockerfile:
      'FROM node:22\nWORKDIR /app/services/api\nCOPY . .\nCMD ["node", "server.js"]\n',
    "services/api/package.json": pkgJSON("api"),
    "services/api/package-lock.json": lock.replaceAll(
      "entry-point-compose",
      "api",
    ),
    "services/api/server.js": "require('mocha');\n",
    "services/api/tools.js": "require('mocha');\n",
  });

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  assert.deepEqual(
    devImportFiles(s),
    ["services/api/server.js"],
    "the file is looked up in services/api, not in the root",
  );
  assert.equal(entryPointsUnknown(s), undefined);
});

void test("without a package for the WORKDIR the path is tried in the folder of the Dockerfile", async (t) => {
  const dir = plainProject(t, {
    Dockerfile:
      'FROM node:22\nWORKDIR /app/services/api\nCOPY . .\nCMD ["node", "server.js"]\n',
  });

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  assert.deepEqual(devImportFiles(s), ["server.js"]);
});

void test("a pm2 file written in JavaScript is not read and not run, and its command is named", async (t) => {
  const dir = plainProject(t, {
    Dockerfile:
      'FROM node:22\nWORKDIR /app\nCMD ["pm2-runtime", "start", "ecosystem.config.js"]\n',
    "ecosystem.config.js":
      "module.exports = { apps: [{ script: 'server.js' }] };\n",
  });
  const stdout = cruiseOutput(["server.js", "tools.js"]);
  const r = await standInRun(
    t,
    ["test", dir, "--only", "package.install,modules.cycles"],
    { containers: [{ match: { cmd: "/jspf/depcruise.js" }, stdout }] },
  );

  const s = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as Full;
  assert.deepEqual(devImportFiles(s), ["server.js", "tools.js"]);
  assert.ok(
    entryPointsUnknown(s)?.message.includes(
      "`pm2-runtime start ecosystem.config.js` (Dockerfile:3)",
    ),
    entryPointsUnknown(s)?.message,
  );
  assert.deepEqual(
    r.docker.lines().filter((l) => l.includes("ecosystem.config.js")),
    [],
    "no container is started for the file",
  );
});

void test("hostile input: a Procfile of 100,000 lines and a pm2 file nested 1,000 deep end in a completed Check", async (t) => {
  const deep = "[".repeat(1000) + "]".repeat(1000);
  const dir = plainProject(t, {
    Procfile: "web: node missing.js\n".repeat(100_000),
    Dockerfile:
      'FROM node:22\nWORKDIR /app\nCMD ["pm2-runtime", "start", "pm2.json"]\n',
    "pm2.json": `{"apps": [{"script": "server.js", "env": ${deep}}]}`,
  });
  const started = Date.now();

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  // Generous: the Run takes a few seconds, a reader that stalls takes minutes.
  assert.ok(Date.now() - started < 90_000);
  const message = entryPointsUnknown(s)?.message ?? "";
  assert.ok(message.includes("and 99990 more"), message.slice(-200));
  assert.ok(message.length < 4000, "the Limitation lists 10 commands");
});

void test("a compose service with an entrypoint script and a command that starts Node still gives the entry point of the command", async (t) => {
  const dir = plainProject(t, {
    "compose.yaml":
      'services:\n  web:\n    build: .\n    entrypoint: ["./docker-entrypoint.sh"]\n    command: ["node", "server.js"]\n',
  });

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  assert.deepEqual(devImportFiles(s), ["server.js"]);
  assert.equal(entryPointsUnknown(s), undefined);
});

void test("a compose service with an entrypoint script and a command that names a missing file is named in the Limitation", async (t) => {
  const dir = plainProject(t, {
    "compose.yaml":
      'services:\n  web:\n    build: .\n    entrypoint: ["./docker-entrypoint.sh"]\n    command: ["node", "missing.js"]\n',
  });

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  const message = entryPointsUnknown(s)?.message ?? "";
  assert.ok(message.includes("`node missing.js` (compose.yaml:5)"), message);
});

void test("pm2 start with a JSON pm2 file reads the file like pm2-runtime start", async (t) => {
  const dir = plainProject(t, {
    "package.json": pkgJSON(
      "entry-point-compose",
      ', "scripts": {"start": "pm2 start ecosystem.json"}',
    ),
    "ecosystem.json": '{"apps": [{"name": "web", "script": "./server.js"}]}',
  });

  const s = await runCycles(t, dir, cruiseOutput(["server.js", "tools.js"]));

  assert.deepEqual(devImportFiles(s), ["server.js"]);
  assert.equal(entryPointsUnknown(s), undefined);
});
