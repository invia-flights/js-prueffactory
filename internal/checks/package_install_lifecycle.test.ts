// The command of the second install step, run with the npm of the machine on a
// small project: the lifecycle scripts run in the order a single `npm ci`
// gives them, and the root package.json is whole again afterwards. The
// Report-level behaviour of the two steps is in cli/package_install_scripts
// tests; this one is about what the shell command does to a real npm.
import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";
import { lifecycleScriptsCommand } from "./package_install.ts";
import { rootScriptFailedMarker } from "./package_install_npm.ts";

const hasNpm = spawnSync("npm", ["--version"]).status === 0;

// run starts a program in a folder with an environment that keeps npm's cache
// and its notices inside the test's folder.
function run(
  cmd: string,
  args: readonly string[],
  cwd: string,
  order: string,
): SpawnSyncReturns<string> {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      ORDER: order,
      npm_config_cache: join(cwd, "..", "cache"),
      npm_config_update_notifier: "false",
      npm_config_audit: "false",
      npm_config_fund: "false",
    },
  });
}

// events are the scripts of the root package, and the ones of npm's that must
// not run: a pre script of a script that is itself an install event.
const rootEvents = [
  "preinstall",
  "install",
  "postinstall",
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
];

test(
  "the lifecycle step runs the scripts of the dependencies and then those of the root package, as one npm ci does, and leaves package.json as it was",
  { skip: hasNpm ? false : "no npm on this machine" },
  (t) => {
    const root = tempDir(t);
    const order = join(root, "order.txt");
    const dep = join(root, "dep");
    const proj = join(root, "proj");
    mkdirSync(dep);
    mkdirSync(proj);
    const echo = (name: string): string => `echo ${name} >> "$ORDER"`;
    writeFileSync(
      join(dep, "package.json"),
      JSON.stringify({
        name: "dep",
        version: "1.0.0",
        scripts: {
          preinstall: echo("dep-preinstall"),
          install: echo("dep-install"),
          postinstall: echo("dep-postinstall"),
        },
      }),
    );
    const packed = run("npm", ["pack", "--silent"], dep, order);
    assert.equal(packed.status, 0, packed.stderr);
    const tarball = join(dep, packed.stdout.trim());
    const scripts: Record<string, string> = {
      // Not an install event: npm runs it for `npm publish` only.
      preprepublish: echo("BAD-preprepublish"),
    };
    for (const e of rootEvents) {
      scripts[e] = echo("root-" + e);
    }
    const manifest =
      JSON.stringify(
        {
          name: "proj",
          version: "1.0.0",
          private: true,
          dependencies: { dep: "file:" + tarball },
          scripts,
        },
        null,
        4,
      ) + "\n";
    writeFileSync(join(proj, "package.json"), manifest);
    const lock = run(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts"],
      proj,
      order,
    );
    assert.equal(lock.status, 0, lock.stderr);

    const download = run("npm", ["ci", "--ignore-scripts"], proj, order);
    assert.equal(download.status, 0, download.stderr);
    assert.throws(() => readFileSync(order), /ENOENT/, "no script ran yet");

    const [sh, ...args] = lifecycleScriptsCommand;
    const r = run(sh ?? "sh", args, proj, order);
    assert.equal(r.status, 0, r.stderr + r.stdout);

    assert.deepEqual(readFileSync(order, "utf8").trim().split("\n"), [
      "dep-preinstall",
      "dep-install",
      "dep-postinstall",
      ...rootEvents.map((e) => "root-" + e),
    ]);
    assert.equal(
      readFileSync(join(proj, "package.json"), "utf8"),
      manifest,
      "package.json is byte for byte what it was",
    );
  },
);

test(
  "the lifecycle step ends with the exit code of the script that failed, and package.json is whole",
  { skip: hasNpm ? false : "no npm on this machine" },
  (t) => {
    const root = tempDir(t);
    const order = join(root, "order.txt");
    const proj = join(root, "proj");
    mkdirSync(proj);
    const manifest =
      JSON.stringify({
        name: "proj",
        version: "1.0.0",
        private: true,
        scripts: {
          postinstall: `echo root-postinstall >> "$ORDER"; exit 7`,
          prepare: `echo NOT-REACHED >> "$ORDER"`,
        },
      }) + "\n";
    writeFileSync(join(proj, "package.json"), manifest);
    const lock = run(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts"],
      proj,
      order,
    );
    assert.equal(lock.status, 0, lock.stderr);

    const [sh, ...args] = lifecycleScriptsCommand;
    const r = run(sh ?? "sh", args, proj, order);

    assert.notEqual(r.status, 0);
    assert.equal(r.status, 7, "the exit code of the script");
    // npm run writes no error block for a root script, so the shell names the
    // event that failed, on a line of its own after the script's output.
    assert.ok(
      ("\n" + r.stderr).endsWith(`\n${rootScriptFailedMarker} postinstall\n`),
      r.stderr,
    );
    assert.equal(readFileSync(order, "utf8").trim(), "root-postinstall");
    assert.equal(readFileSync(join(proj, "package.json"), "utf8"), manifest);
  },
);
