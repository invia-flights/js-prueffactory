import { join } from "node:path";

import type { Package } from "../discovery/discovery.ts";
import { dir as pathDir } from "../gocompat/path.ts";
import { type Schema, unmarshal } from "../gocompat/unmarshal.ts";
import { Applicable, NotApplicable } from "../resultset/types.ts";
import { type Check, register } from "./check.ts";
import { lintExistingID } from "./lint_existing_parse.ts";
import { runLintExisting } from "./lint_existing_run.ts";
import {
  nodeImages,
  packageInstallID,
  unsupportedInstallReason,
} from "./package_install.ts";
import { readPrefix, regularSize } from "./readcap.ts";

export { lintExistingID };

// lintExisting runs the project's own linter, ESLint or Biome, at the version
// the lockfile locked, from the package's node_modules in the Working copy,
// with the project's own configuration and check-only. A project with both
// linters gets both. Diagnostics of error level are Gates in Source code (the
// File class after the test file probe) and errors without a Gate elsewhere;
// warnings are warnings. A configuration the linter cannot load and a linter
// that is missing after the install are Gates too (Go: lint_existing.go,
// lint_existing_run.go, lint_existing_parse.go).
//
// Unlike the combined ESLint run, this Check executes the project's own
// configuration, which is JavaScript and therefore project code. It runs in
// the package's Node image on the Run's internal network, with the Working
// copy mounted read-only.
export const lintExisting: Check = {
  applicability(p, c) {
    if (c.package === null) {
      return [
        NotApplicable,
        "lint.existing examines packages, and this is the project Context",
      ];
    }
    const l = lintersOf(p.root, c.package);
    if (!(l.biome || runsESLint(l))) {
      if (l.eslint) {
        return [
          NotApplicable,
          "ESLint is a dependency, but there is no ESLint configuration (no eslint.config.* in the package or an ancestor folder, no legacy .eslintrc, .eslintrc.js, .eslintrc.cjs, .eslintrc.yaml, .eslintrc.yml or .eslintrc.json in either, no eslintConfig in package.json), so the project has no linter setup to run and ESLint is probably used as a library",
        ];
      }
      return [
        NotApplicable,
        "the package has neither ESLint nor Biome as a dependency, so there is no locked version of either to run (a configuration file alone does not count)",
      ];
    }
    return [Applicable, unsupportedInstallReason(c)];
  },

  prerequisites() {
    return [packageInstallID];
  },

  usesWorkingCopy() {
    return true;
  },

  /** images tells the engine which image run will use. */
  images(c) {
    return nodeImages(c);
  },

  run: runLintExisting,
};

register(lintExistingID, lintExisting);

/** Linters are the linters a package declares and configures. */
export interface Linters {
  eslint: boolean;
  biome: boolean;
  /** eslintConfigured is true for a flat or a legacy ESLint configuration. */
  eslintConfigured: boolean;
  /**
   * legacyESLint is the path, relative to the package folder, of the legacy
   * ESLint configuration that applies to the package: a file of
   * legacyConfigNames in the package folder or the nearest ancestor folder
   * inside the project ("../../.eslintrc.json"), or "package.json" for an
   * `eslintConfig` key. It is empty for none, and also when the package has a
   * flat config, which ESLint 9 and newer use instead.
   */
  legacyESLint: string;
}

/**
 * runsESLint says whether the Check runs ESLint: it is a dependency and the
 * project configures it.
 */
export function runsESLint(l: Linters): boolean {
  return l.eslint && l.eslintConfigured;
}

/** flatConfigNames are the files ESLint reads as its flat configuration. */
export const flatConfigNames = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
];

/**
 * hasFlatESLintConfig looks for a flat config the way ESLint resolves it: in
 * the package folder, then in each ancestor folder up to the project root.
 * Only regular files count.
 */
export function hasFlatESLintConfig(root: string, pkg: Package): boolean {
  let d = pkg.path;
  for (;;) {
    for (const name of flatConfigNames) {
      if (regularSize(root, join(d, name)) !== undefined) {
        return true;
      }
    }
    if (d === "." || d === "") {
      return false;
    }
    d = pathDir(d);
  }
}

/**
 * legacyConfigNames are the files ESLint reads as its legacy configuration,
 * in the order ESLint prefers them. A name that only starts with `.eslintrc`
 * is no configuration.
 */
export const legacyConfigNames = [
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.yaml",
  ".eslintrc.yml",
  ".eslintrc.json",
  ".eslintrc",
];

/** legacyConfigIn is the legacy config file of folder d, or "". */
function legacyConfigIn(root: string, d: string): string {
  for (const name of legacyConfigNames) {
    if (regularSize(root, join(d, name)) !== undefined) {
      return name;
    }
  }
  return "";
}

/**
 * legacyConfigAbove looks for a legacy config file in each ancestor folder of
 * the package, nearest first, up to the project root. Only regular files
 * count. It returns the path relative to the package folder, or "".
 */
function legacyConfigAbove(root: string, pkg: Package): string {
  let d = pkg.path;
  let up = "";
  while (d !== "." && d !== "") {
    d = pathDir(d);
    up += "../";
    const name = legacyConfigIn(root, d);
    if (name !== "") {
      return `${up}${name}`;
    }
  }
  return "";
}

/** maxLintManifestBytes caps the package.json that is read to find the linters. */
const maxLintManifestBytes = 1 << 20;

const rawMap = (type: string): Schema => ({
  kind: "map",
  type,
  elem: { kind: "raw" },
});

const lintManifest: Schema = {
  kind: "struct",
  type: "struct { Dependencies map[string]json.RawMessage; DevDependencies map[string]json.RawMessage; ESLintConfig json.RawMessage }",
  fields: [
    {
      name: "dependencies",
      schema: rawMap("map[string]json.RawMessage"),
    },
    {
      name: "devDependencies",
      schema: rawMap("map[string]json.RawMessage"),
    },
    { name: "eslintConfig", schema: { kind: "raw" } },
  ],
};

interface LintManifest {
  dependencies: Map<string, unknown> | null;
  devDependencies: Map<string, unknown> | null;
  eslintConfig: Uint8Array | null;
}

/**
 * lintersOf finds the linters a package declares in its manifest, and the
 * ESLint configuration that applies to it: a flat config, or else the nearest
 * legacy one (a file of the package folder, the `eslintConfig` key of its
 * package.json, a file of an ancestor folder up to the project root).
 */
export function lintersOf(root: string, pkg: Package): Linters {
  const l: Linters = {
    eslint: false,
    biome: false,
    eslintConfigured: false,
    legacyESLint: "",
  };
  const flat = hasFlatESLintConfig(root, pkg);
  if (!flat) {
    l.legacyESLint = legacyConfigIn(root, pkg.path);
  }
  const rel = join(pkg.path, "package.json");
  const size = regularSize(root, rel);
  if (size === undefined || size > maxLintManifestBytes) {
    return l;
  }
  let m: LintManifest;
  try {
    m = unmarshal(
      readPrefix(root, rel, size + 1),
      lintManifest,
    ) as LintManifest;
  } catch {
    return l;
  }
  for (const deps of [m.dependencies, m.devDependencies]) {
    if (deps?.has("eslint") === true) {
      l.eslint = true;
    }
    if (deps?.has("@biomejs/biome") === true) {
      l.biome = true;
    }
  }
  const config = m.eslintConfig;
  // With a flat config, ESLint 9 and newer read it and nothing else.
  if (!flat && l.legacyESLint === "") {
    // The eslintConfig key of the package is nearer than any ancestor folder.
    if (
      config !== null &&
      config.length > 0 &&
      Buffer.from(config).toString("latin1") !== "null"
    ) {
      l.legacyESLint = "package.json";
    } else {
      l.legacyESLint = legacyConfigAbove(root, pkg);
    }
  }
  l.eslintConfigured = l.legacyESLint !== "" || flat;
  return l;
}
