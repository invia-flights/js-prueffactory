// The Inventory's file hashes: the SHA-256 of every Test code file and of every
// test, lint, coverage, Knip and TypeScript config file, manifest and lockfile
// of the Snapshot. They make a change to such a file visible, because the
// Suppression counts do not see what a config file sets. The Run itself
// writes them, whatever the Selection holds: no Check owns them, so excluding
// one Check never removes them.
import { createHash } from "node:crypto";

import { type Project, TestCode } from "../discovery/discovery.ts";
import { base } from "../gocompat/path.ts";
import { compareBytes } from "../gocompat/strings.ts";
import type { FileClass, FileHash, Limitation } from "../resultset/types.ts";
import { cutList } from "./cut_text.ts";
import { isKnipConfigName } from "./knip_config_names.ts";
import {
  errNotRegular,
  errTooLarge,
  maxProjectFileBytes,
  readProjectFile,
  reasonTooLarge,
} from "./readcap.ts";
import { shownPath } from "./shown_text.ts";
import { Turns } from "./turns.ts";

/** InventoryHashes is the file hashes of a Run and what they could not cover. */
export interface InventoryHashes {
  /** hashes are sorted by path, in bytes. */
  hashes: FileHash[];
  limitations: Limitation[];
}

/**
 * configRole returns the Inventory role of a test, lint, coverage, Knip or
 * TypeScript config file, a manifest or a lockfile, or "" for any other file.
 */
export function configRole(rel: string): string {
  const name = base(rel);
  switch (name) {
    case "package.json":
      return "manifest";
    case "package-lock.json":
    case "npm-shrinkwrap.json":
    case "yarn.lock":
    case "pnpm-lock.yaml":
    case "bun.lock":
    case "bun.lockb":
      return "lockfile";
    case ".eslintignore":
    case "biome.json":
    case "biome.jsonc":
      return "lint_config";
  }
  // The config files of Knip: a config of `"ignore": ["**"]` empties
  // quality.unused, so the hash makes an attempt that adds one visible.
  if (isKnipConfigName(name)) {
    return "knip_config";
  }
  const hasPrefix = (...prefixes: string[]): boolean =>
    prefixes.some((p) => name.startsWith(p));
  if (
    hasPrefix(
      ".mocharc",
      "jest.config.",
      "vitest.config.",
      "vitest.workspace.",
      "ava.config.",
      "karma.conf.",
      ".taprc",
    )
  ) {
    return "test_config";
  }
  if (hasPrefix("eslint.config.", ".eslintrc")) {
    return "lint_config";
  }
  if (hasPrefix(".c8rc", ".nycrc", "c8.config.", ".istanbul")) {
    return "coverage_config";
  }
  if (
    (name.startsWith("tsconfig") || name.startsWith("jsconfig")) &&
    name.endsWith(".json")
  ) {
    return "typescript_config";
  }
  return "";
}

/**
 * unhashedClasses are the File classes whose files get no hash: Test data may
 * hold copies of config files on purpose, and generated files are not the
 * project's own choice. The step is no Check, so the table of
 * file_class_table.ts, which holds a row per Check, does not apply.
 */
const unhashedClasses: readonly FileClass[] = ["test_data", "build_output"];

/** reasonNotHashed is the Limitation code for files the Inventory could not read. */
export const reasonNotHashed = "read_failed";

/**
 * inventoryFileHashes hashes the files of the Project that have a role. The
 * Project is the view with the files the test runners load as Test code.
 * Test data and Build output get no hash, a link or another special file is
 * left alone, and a file over maxProjectFileBytes or one that cannot be read
 * is named in a Limitation. The loop gives the event loop a turn and ends
 * with the signal, as a Check's loops do.
 */
export async function inventoryFileHashes(
  signal: AbortSignal,
  project: Project,
  snapshotDir: string,
): Promise<InventoryHashes> {
  const hashes: FileHash[] = [];
  const tooLarge: string[] = [];
  const unreadable: string[] = [];
  const turns = new Turns(signal);

  for (const f of project.files) {
    await turns.next();
    if (unhashedClasses.includes(f.class)) {
      continue;
    }
    let role = configRole(f.path);
    if (role === "" && f.class === TestCode) {
      role = "test_code";
    }
    if (role === "") {
      continue;
    }
    let data: Uint8Array;
    try {
      data = readProjectFile({ snapshotDir }, f.path);
    } catch (err) {
      if (err === errNotRegular) {
        continue;
      }
      (err === errTooLarge ? tooLarge : unreadable).push(f.path);
      continue;
    }
    hashes.push({
      path: f.path,
      role,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
  }

  hashes.sort((a, b) => compareBytes(a.path, b.path));
  const limitations: Limitation[] = [];
  if (tooLarge.length > 0) {
    limitations.push({
      reason_code: reasonTooLarge,
      message: `${String(tooLarge.length)} file(s) are over ${String(maxProjectFileBytes >> 20)} MiB and got no hash in the Inventory: ${cutList(tooLarge.map(shownPath), 20).join(", ")}`,
      check_id: null,
      path: null,
    });
  }
  if (unreadable.length > 0) {
    limitations.push({
      reason_code: reasonNotHashed,
      message: `${String(unreadable.length)} file(s) could not be read and got no hash in the Inventory: ${cutList(unreadable.map(shownPath), 20).join(", ")}`,
      check_id: null,
      path: null,
    });
  }
  return { hashes, limitations };
}
