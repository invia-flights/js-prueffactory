// The pinned toolset packages for the toolset test group (`npm run test:toolset`,
// files named `<name>.toolset.test.ts`): the folder that dev/toolsettest
// installs the toolset's lockfile into. Where a Run mounts a cache volume, a
// toolset test uses this folder.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { installFolder } from "../../dev/toolsettest/install.ts";
import { type Cleanup, tempDir } from "./fs.testutil.ts";

const root = join(import.meta.dirname, "..", "..");

/**
 * toolsetModules is the node_modules folder of the toolset install: what a
 * Run finds at ToolBin. It throws when the install is not there; `npm run
 * test:toolset` makes it.
 */
export function toolsetModules(): string {
  const modules = join(root, installFolder, "node_modules");
  if (!existsSync(join(modules, "eslint", "package.json"))) {
    throw new Error(
      `the toolset packages are not installed in ${installFolder}/: run npm run test:toolset, which installs them`,
    );
  }
  return modules;
}

/** HelperRun is what a helper of internal/checks/js answered. */
export interface HelperRun {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * runHelper runs a helper of internal/checks/js (a file name such as
 * "eslint-run.js") under the Node that runs the tests, with the document as the
 * file its first argument names, as a container does. The helper's own folders
 * are the ones the document names. args follow the file name, and cwd is the
 * folder the helper starts in.
 */
export function runHelper(
  t: Cleanup,
  helper: string,
  document: string | Uint8Array,
  options: { args?: readonly string[]; cwd?: string } = {},
): HelperRun {
  const dir = tempDir(t, "jspf-helper-");
  const input = join(dir, "input.json");
  writeFileSync(input, document);
  // A container holds the helper in /jspf, a folder without a package.json,
  // so Node runs it as CommonJS. The repository's own package.json says
  // "type": "module", so the helper runs from a copy, with the other helpers
  // next to it: some start another one from their own folder.
  const helpers = join(root, "internal", "checks", "js");
  for (const name of readdirSync(helpers)) {
    if (name.endsWith(".js"))
      copyFileSync(join(helpers, name), join(dir, name));
  }
  const script = join(dir, helper);
  const run = spawnSync(
    process.execPath,
    [script, input, ...(options.args ?? [])],
    {
      cwd: options.cwd,
      encoding: "buffer",
      maxBuffer: 256 * 1024 * 1024,
      timeout: 280_000,
    },
  );
  if (run.error !== undefined) throw run.error;
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr.toString("utf8"),
  };
}
