// Command toolsettest runs the toolset test group: the `*.toolset.test.ts`
// files, which execute the helpers of internal/checks/js that need the pinned
// toolset packages (ESLint, Ajv, dependency-cruiser, jscpd) without Docker.
//
//   npm run test:toolset
//
// It installs internal/toolset/npm/package-lock.json with `npm ci
// --ignore-scripts` into ./toolset-install (git ignores it), unless the folder
// already holds that lockfile, and then runs `node --test` on the globs it
// is given. The install needs network access the first time. Exit code: the
// one of `node --test`, or 1 when the install failed.
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import process from "node:process";

import {
  npmLockfileBytes,
  npmManifestBytes,
} from "../../internal/toolset/npmtools.ts";
import { isEntryScript } from "../entry_script.ts";
import { ensureToolsetInstall, installFolder, npmCI } from "./install.ts";

if (isEntryScript(import.meta.url, process.argv[1])) {
  const root = resolve(import.meta.dirname, "..", "..");
  const globs = process.argv.slice(2);
  if (globs.length === 0) {
    // `node --test` without a pattern would run every test file it finds.
    process.stderr.write(
      "usage: node dev/toolsettest/main.ts <glob of *.toolset.test.ts files>...\n",
    );
    process.exit(2);
  }
  const folder = join(root, installFolder);
  try {
    const outcome = ensureToolsetInstall({
      folder,
      manifest: npmManifestBytes(),
      lockfile: npmLockfileBytes(),
      npmCI,
    });
    process.stdout.write(
      outcome === "reused"
        ? `toolset packages: reusing ${installFolder}/\n`
        : `toolset packages: installed into ${installFolder}/\n`,
    );
  } catch (err) {
    process.stderr.write(
      `toolsettest: the install failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
  const run = spawnSync(
    process.execPath,
    ["--test", "--test-timeout=600000", ...globs],
    { cwd: root, stdio: "inherit" },
  );
  process.exitCode = run.status ?? 1;
}
