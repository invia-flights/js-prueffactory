// The install behind `npm run test:toolset`. The toolset's npm tools (ESLint,
// Ajv, dependency-cruiser, jscpd and the rest) are installed from the manifest
// and lockfile that ship in internal/toolset/npm, with `npm ci
// --ignore-scripts`, as a Run installs them into its cache volume. Here they
// go into a folder of their own, which git ignores, so that the helpers of
// internal/checks/js can run on the host without Docker. The install is made
// once per manifest and lockfile: a stamp says which pair the folder holds.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** installFolder is the folder below the repository root that holds the install. */
export const installFolder = "toolset-install";

/** stampFile is written last: it holds the digest of the pair that was installed. */
const stampFile = ".installed-for";

export interface ToolsetInstall {
  /** folder is where the packages go: folder/node_modules. */
  folder: string;
  manifest: Uint8Array;
  lockfile: Uint8Array;
  /** npmCI installs the lockfile in folder; it throws when the install fails. */
  npmCI: (folder: string) => void;
}

/** toolsetDigest identifies a manifest and lockfile pair. */
function toolsetDigest(manifest: Uint8Array, lockfile: Uint8Array): string {
  return createHash("sha256")
    .update(manifest)
    .update("\0")
    .update(lockfile)
    .digest("hex");
}

/**
 * ensureToolsetInstall installs the toolset's packages into the folder unless
 * the folder already holds them for this manifest and lockfile. It returns
 * "reused" or "installed". A failed install leaves no stamp, so the next call
 * starts again from a clean node_modules.
 */
export function ensureToolsetInstall(
  cfg: ToolsetInstall,
): "installed" | "reused" {
  const digest = toolsetDigest(cfg.manifest, cfg.lockfile);
  const stamp = join(cfg.folder, stampFile);
  const modules = join(cfg.folder, "node_modules");
  if (
    existsSync(modules) &&
    existsSync(stamp) &&
    readFileSync(stamp, "utf8") === digest
  ) {
    return "reused";
  }
  rmSync(cfg.folder, { recursive: true, force: true });
  mkdirSync(cfg.folder, { recursive: true });
  writeFileSync(join(cfg.folder, "package.json"), cfg.manifest);
  writeFileSync(join(cfg.folder, "package-lock.json"), cfg.lockfile);
  cfg.npmCI(cfg.folder);
  writeFileSync(stamp, digest);
  return "installed";
}

/** npmCI runs `npm ci --ignore-scripts` in the folder, with output on the terminal. */
export function npmCI(folder: string): void {
  const run = spawnSync(
    "npm",
    ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    {
      cwd: folder,
      stdio: "inherit",
      env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false" },
    },
  );
  if (run.error !== undefined) {
    throw new Error(`cannot run npm: ${run.error.message}`, {
      cause: run.error,
    });
  }
  if (run.status !== 0) {
    throw new Error(`npm ci exited with ${String(run.status)}`);
  }
}
