// lint.typed: the flat config module the Check generates, with the helper
// js/typed-lint-rules.js pasted into it, loaded and run with the toolset's
// typescript-eslint, ESLint and TypeScript at the pinned versions, no Docker.
// Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { toolsetModules } from "../testkit/toolset.testutil.ts";
import { ToolBin } from "../toolvolume/toolvolume.ts";
import "./all.ts";
import {
  parseTypedLintOutput,
  typedLintCommand,
  typedLintConfigModule,
  typedLintFileNames,
  typedLintRuleNames,
  typedLintTsconfig,
} from "./lint_typed.ts";
import { fileListFiles } from "./file_list_tool.ts";
import { typesInput } from "./types.testutil.ts";

/**
 * onHost moves what the Check generated for a container to the host: the
 * toolset's packages are in the install folder, the Snapshot's package at
 * /work and the generated files at /jspf are in folders of the test.
 */
function onHost(
  text: string,
  paths: { modules: string; work: string; config: string },
): string {
  // One pass, and only whole folder names: a replaced path may itself hold
  // "/work" (a folder named /worktrees).
  const hostOf = new Map([
    [ToolBin, paths.modules],
    ["/work", paths.work],
    ["/jspf", paths.config],
  ]);
  const names = [...hostOf.keys()].map((p) => p.replaceAll("/", "\\/"));
  return text.replace(
    new RegExp(`(?:${names.join("|")})(?![\\w-])`, "g"),
    (m) => hostOf.get(m) ?? m,
  );
}

test("the generated config names exactly the rules of the Check, and each is a rule of the pinned typescript-eslint", async (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "src/a.js": "'use strict';\nmodule.exports = 1;\n",
  });
  const config = tempDir(t);
  const modules = toolsetModules();
  writeFiles(config, {
    "eslint.config.mjs": onHost(typedLintConfigModule(input), {
      modules,
      work: "/unused",
      config,
    }),
  });

  const loaded = (await import(
    pathToFileURL(join(config, "eslint.config.mjs")).href
  )) as {
    default: {
      rules?: Record<string, unknown>;
      plugins?: Record<string, { rules: Record<string, unknown> }>;
    }[];
  };

  const main = loaded.default[0];
  assert.deepEqual(Object.keys(main?.rules ?? {}).sort(), typedLintRuleNames());
  const plugin = main?.plugins?.["@typescript-eslint"];
  for (const name of typedLintRuleNames()) {
    assert.ok(
      plugin?.rules[name.replace("@typescript-eslint/", "")],
      `${name} is a rule of the pinned typescript-eslint`,
    );
  }
});

test("the three rules report on a prepared package, and a promise chain that ends in a handler of unknown type counts as handled", (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "src/a.js": [
      "'use strict';",
      "async function load() { return 1; }",
      "function floating() { load(); }",
      "function handled(next) { load().catch(next); }",
      "async function awaitsAValue() { await 1; }",
      "module.exports = { floating, handled, awaitsAValue };",
      "",
    ].join("\n"),
  });
  const work = input.snapshotDir;
  const config = tempDir(t);
  const paths = { modules: toolsetModules(), work, config };
  writeFiles(config, {
    "eslint.config.mjs": onHost(typedLintConfigModule(input), paths),
    "tsconfig.json": onHost(typedLintTsconfig(input), paths),
  });

  // What a container holds besides the config: the helper and the list.
  for (const f of fileListFiles(
    "/jspf/typedlint-files.json",
    typedLintFileNames(["src/a.js"]),
  )) {
    writeFiles(config, {
      [onHost(f.path, paths).slice(config.length)]: f.content,
    });
  }
  const command = typedLintCommand().map((a) => onHost(a, paths));
  const run = spawnSync(process.execPath, command.slice(1), {
    cwd: work,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 280_000,
  });

  // ESLint exits 0 for warnings only.
  assert.equal(run.status, 0, run.stderr.toString());
  const messages = parseTypedLintOutput(run.stdout, work);
  assert.deepEqual(
    messages.map((m) => [m.path, m.rule_id, m.line]),
    [
      ["src/a.js", "@typescript-eslint/no-floating-promises", 3],
      ["src/a.js", "@typescript-eslint/await-thenable", 5],
    ],
    "the chain with .catch(next) on line 4 is not reported",
  );
});
