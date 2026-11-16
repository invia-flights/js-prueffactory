// The unused-export check of the repository (`npm run knip`, a pre-commit hook)
// runs the same Knip version that the toolset runs on a project, so a maintainer
// sees the tool's own output on the tool's own sources. The pin of the
// toolset is internal/toolset/knip.ts; the first tests fail when the
// development dependency or the root lockfile names another version. The
// others run the configuration (knip.jsonc) on a small project and show that
// a new unused export or file fails the check, as the hook and CI run it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";

import { tempDir, writeFiles } from "../internal/testkit/fs.testutil.ts";
import "../internal/toolset/all.ts";
import { npmTool } from "../internal/toolset/npmtools.ts";

function repoFile(name: string): string {
  return readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
}

interface Manifest {
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}
interface Lock {
  packages?: Record<
    string,
    { version?: string; devDependencies?: Record<string, string> }
  >;
}

describe("the Knip of the repository's own check", () => {
  const pinned = npmTool("knip")?.version;

  test("the toolset pins Knip", () => {
    assert.equal(typeof pinned, "string");
  });

  test("package.json names that version exactly as a development dependency", () => {
    const manifest = JSON.parse(repoFile("package.json")) as Manifest;
    assert.equal(manifest.devDependencies?.knip, pinned);
  });

  test("package-lock.json installs that version and lists it for the root", () => {
    const lock = JSON.parse(repoFile("package-lock.json")) as Lock;
    assert.equal(lock.packages?.["node_modules/knip"]?.version, pinned);
    assert.equal(lock.packages?.[""]?.devDependencies?.knip, pinned);
  });
});

const knipBin = new URL("../node_modules/knip/bin/knip.js", import.meta.url)
  .pathname;

/** A small project with the repository's own Knip configuration. */
const baseline: Record<string, string> = {
  "package.json": '{ "name": "scratch", "private": true, "type": "module" }\n',
  "knip.jsonc": repoFile("knip.jsonc"),
  "cmd/js-prueffactory/main.ts":
    'import { used } from "../../internal/a.ts";\nconsole.log(used);\n',
  "internal/a.ts": "export const used = 1;\n",
};

/** runKnip runs Knip as `npm run knip` does, on the baseline plus changes. */
function runKnip(
  t: TestContext,
  changes: Record<string, string>,
): { code: number | null; output: string } {
  const dir = tempDir(t);
  writeFiles(dir, { ...baseline, ...changes });
  const r = spawnSync(process.execPath, [knipBin], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home") },
  });
  return { code: r.status, output: r.stdout + r.stderr };
}

describe("the repository's Knip configuration", () => {
  test("passes on a project without dead code", (t) => {
    const r = runKnip(t, {});
    assert.equal(r.code, 0, r.output);
  });

  test("an export that only a test uses is in use", (t) => {
    const r = runKnip(t, {
      "internal/a.ts": "export const used = 1;\nexport const inTest = 2;\n",
      "internal/a.test.ts":
        'import { inTest } from "./a.ts";\nconsole.log(inTest);\n',
    });
    assert.equal(r.code, 0, r.output);
  });

  test("a new export that nothing uses fails and is named", (t) => {
    const r = runKnip(t, {
      "internal/a.ts": "export const used = 1;\nexport const deadExport = 2;\n",
    });
    assert.notEqual(r.code, 0, r.output);
    assert.match(r.output, /deadExport/);
    assert.match(r.output, /internal\/a\.ts/);
  });

  test("a new exported type that nothing uses fails", (t) => {
    const r = runKnip(t, {
      "internal/a.ts": "export const used = 1;\nexport type Dead = string;\n",
    });
    assert.notEqual(r.code, 0, r.output);
    assert.match(r.output, /Dead/);
  });

  test("a new file that nothing imports fails", (t) => {
    const r = runKnip(t, { "internal/orphan.ts": "export const x = 1;\n" });
    assert.notEqual(r.code, 0, r.output);
    assert.match(r.output, /internal\/orphan\.ts/);
  });

  test("an export of a test utility that no test uses fails", (t) => {
    const r = runKnip(t, {
      "internal/kit.testutil.ts": "export const deadKitExport = 1;\n",
      "internal/a.test.ts":
        'import "./kit.testutil.ts";\nimport { used } from "./a.ts";\nconsole.log(used);\n',
    });
    assert.notEqual(r.code, 0, r.output);
    assert.match(r.output, /deadKitExport/);
  });

  test("a preload or child file that a test starts by path is in use", (t) => {
    const r = runKnip(t, {
      "internal/x.preload.testutil.ts": "process.title = 'x';\n",
      "internal/y.child.testutil.ts": "process.title = 'y';\n",
    });
    assert.equal(r.code, 0, r.output);
  });
});

describe("the script and the hook that run Knip", () => {
  test("npm run knip runs Knip, and npm run check runs it before the tests", () => {
    const scripts = (JSON.parse(repoFile("package.json")) as Manifest).scripts;
    assert.equal(scripts?.knip, "knip");
    assert.match(
      scripts.check ?? "",
      /npm run typecheck && npm run knip && npm test$/,
    );
  });

  test("a pre-commit hook runs it for a change of any source", () => {
    // The lines of the hook: from its id to the next line that is not indented
    // by more than the id's own line.
    const lines = repoFile(".pre-commit-config.yaml").split("\n");
    const start = lines.indexOf("      - id: knip");
    assert.notEqual(start, -1, "no hook with the id knip");
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((l) => !l.startsWith("        "));
    const hook = rest.slice(0, end === -1 ? rest.length : end).join("\n");
    assert.match(hook, /^ +entry: npm run --silent knip$/m);
    assert.match(hook, /^ +language: system$/m);
    assert.match(hook, /^ +pass_filenames: false$/m);
    assert.match(hook, /^ +files: \\\.\(ts\|js\)\$/m);
  });
});
