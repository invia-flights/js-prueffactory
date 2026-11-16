// Every reader of a package.json sees the same file (spec 25, ticket 02,
// finding G6). One table of files, one row per file, and a probe for each
// place that looks into a manifest: Discovery (the test script and the Node
// version), the lockfile load, lint.existing, the module type ESLint is
// given, the Knip key, the `allowScripts` key, the scripts that the Mocha
// facts read, the entry points of modules.cycles and the manifest of the
// registry Checks. A probe says whether it found what the manifest holds.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { load } from "../lockfile/load.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { packageContext } from "./checks.testutil.ts";
import { readPackageFacts } from "./eslint_run.ts";
import { Input } from "./input.ts";
import { lintersOf } from "./lint_existing.ts";
import { declaresAllowScripts } from "./package_install_scripts.ts";
import { cyclesEntryPoints } from "./modules_cycles.ts";
import { readScripts as mochaScripts } from "./quality_unused_mocha.ts";
import { ownKnipConfig } from "./quality_unused_knip_config.ts";
import { manifestOfPackage } from "./registry_fetch.ts";

const bom = "﻿";
const manifest = JSON.stringify({
  name: "x",
  type: "module",
  main: "a.js",
  knip: { entry: ["a.js"] },
  allowScripts: { a: true },
  eslintConfig: { rules: {} },
  scripts: { test: "mocha", start: "node a.js" },
  dependencies: { eslint: "9.0.0" },
  engines: { node: ">=22" },
});
const maxBytes = 16 << 20;

interface Row {
  readonly name: string;
  /** write puts the manifest in the Snapshot at root; outside is a folder next to it. */
  readonly write: (root: string, outside: string) => void;
  /** seen says whether the manifest's content is seen by every reader. */
  readonly seen: boolean;
}

const put = (root: string, text: string): void => {
  writeFileSync(join(root, "package.json"), text);
};

const rows: readonly Row[] = [
  {
    name: "plain",
    write: (r) => {
      put(r, manifest);
    },
    seen: true,
  },
  {
    name: "a byte order mark",
    write: (r) => {
      put(r, bom + manifest);
    },
    seen: true,
  },
  {
    name: "a link to a file inside the project",
    write: (r) => {
      writeFileSync(join(r, "real.json"), manifest);
      symlinkSync("real.json", join(r, "package.json"));
    },
    seen: true,
  },
  {
    name: "a link to a file outside the project",
    write: (r, o) => {
      writeFileSync(join(o, "outside.json"), manifest);
      symlinkSync(join(o, "outside.json"), join(r, "package.json"));
    },
    seen: false,
  },
  {
    name: "a comment",
    write: (r) => {
      put(r, manifest.replace("{", "{ /* c */"));
    },
    seen: false,
  },
  {
    name: "a trailing comma",
    write: (r) => {
      put(r, manifest.replace(/}$/, ",}"));
    },
    seen: false,
  },
  {
    name: "not JSON",
    write: (r) => {
      put(r, "name: x\n");
    },
    seen: false,
  },
  {
    name: "an array",
    write: (r) => {
      put(r, `[${manifest}]`);
    },
    seen: false,
  },
  {
    name: "a file of more than 1 MiB and less than 16 MiB",
    write: (r) => {
      put(r, manifest.replace("{", `{"pad":"${"a".repeat(2 << 20)}",`));
    },
    seen: true,
  },
  {
    name: "a file over 16 MiB",
    write: (r) => {
      put(r, manifest.replace("{", `{"pad":"${"a".repeat(maxBytes)}",`));
    },
    seen: false,
  },
];

function probes(root: string): Record<string, boolean> {
  const proj = discover(root);
  const pkg = proj.packages.find((p) => p.path === ".");
  assert.ok(pkg, "the folder is a package");
  const input = new Input({
    project: proj,
    context: packageContext(proj, "."),
    originalPath: "/original",
    snapshotDir: root,
  });
  return {
    discovery: !pkg.limitations.some(
      (l) => l.reason_code === "package_json_unreadable",
    ),
    load: load(root).manifest?.dependencies.has("eslint") === true,
    lintExisting: lintersOf(root, pkg).eslint,
    moduleType: readPackageFacts(input).moduleType,
    knip: ownKnipConfig(input) === "package.json",
    allowScripts: declaresAllowScripts(input, root),
    mochaScripts: mochaScripts(root, ".").has("start"),
    registry: manifestOfPackage(input)?.dependencies.has("eslint") === true,
  };
}

for (const row of rows) {
  test(`every reader of package.json agrees on ${row.name}`, (t) => {
    const parent = tempDir(t);
    const root = join(parent, "project");
    const outside = join(parent, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    row.write(root, outside);

    const want = Object.fromEntries(
      Object.keys(probes(root)).map((name) => [name, row.seen]),
    );
    assert.deepEqual(probes(root), want);
  });
}

test("modules.cycles takes the entry points of a package.json with a byte order mark", async (t) => {
  const root = tempDir(t);
  writeFileSync(join(root, "a.js"), "export const a = 1;\n");
  put(root, bom + manifest);
  const proj = discover(root);
  const input = new Input({
    project: proj,
    context: packageContext(proj, "."),
    originalPath: "/original",
    snapshotDir: root,
  });
  const entries = await cyclesEntryPoints(new AbortController().signal, input, [
    "a.js",
  ]);
  assert.deepEqual(entries.files, ["a.js"]);
});
