// lint.existing's Applicability. The linters themselves run in Docker
// (ticket 21 of the port).
import assert from "node:assert/strict";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { lintersOf } from "./lint_existing.ts";
import {
  type Applicability,
  Applicable,
  NotApplicable,
} from "../resultset/types.ts";
import {
  impl,
  packageContext,
  projectContext,
  tempDir,
  tree,
  writeTree,
} from "./checks.testutil.ts";

const eslint = '{"devDependencies":{"eslint":"^9"}}';
const biome = '{"devDependencies":{"@biomejs/biome":"2.1.2"}}';

describe("lint.existing applies to packages that have Biome or a configured ESLint", () => {
  const cases: [string, Record<string, string>, Applicability][] = [
    [
      "neither linter",
      { "package.json": '{"name":"x"}', "a.js": "1;\n" },
      NotApplicable,
    ],
    [
      "eslint as a dependency with a flat config",
      { "package.json": eslint, "eslint.config.js": "export default [];\n" },
      Applicable,
    ],
    [
      "eslint as a production dependency with a flat config",
      {
        "package.json": '{"dependencies":{"eslint":"^9"}}',
        "eslint.config.mjs": "export default [];\n",
      },
      Applicable,
    ],
    [
      "a flat config in cjs",
      { "package.json": eslint, "eslint.config.cjs": "module.exports = [];\n" },
      Applicable,
    ],
    [
      "a flat config in ts",
      { "package.json": eslint, "eslint.config.ts": "export default [];\n" },
      Applicable,
    ],
    [
      "a flat config in mts",
      { "package.json": eslint, "eslint.config.mts": "export default [];\n" },
      Applicable,
    ],
    [
      "a flat config in cts",
      { "package.json": eslint, "eslint.config.cts": "export default [];\n" },
      Applicable,
    ],
    [
      "a legacy .eslintrc without extension",
      { "package.json": eslint, ".eslintrc": "{}\n" },
      Applicable,
    ],
    [
      "a legacy .eslintrc.json",
      { "package.json": eslint, ".eslintrc.json": "{}\n" },
      Applicable,
    ],
    [
      "a legacy .eslintrc.yaml",
      { "package.json": eslint, ".eslintrc.yaml": "root: true\n" },
      Applicable,
    ],
    [
      "eslintConfig in package.json",
      {
        "package.json":
          '{"devDependencies":{"eslint":"^9"},"eslintConfig":{"root":true}}',
      },
      Applicable,
    ],
    [
      "eslintConfig null is no configuration",
      {
        "package.json":
          '{"devDependencies":{"eslint":"^9"},"eslintConfig":null}',
      },
      NotApplicable,
    ],
    [
      "manifest keys match without regard to case, as Go's decoder does",
      { "package.json": '{"DevDependencies":{"@biomejs/biome":"2"}}' },
      Applicable,
    ],
    ["biome as a dependency", { "package.json": biome }, Applicable],
    [
      "a dependency with its config",
      { "package.json": biome, "biome.json": "{}\n" },
      Applicable,
    ],
    [
      "eslint without any configuration, but biome as well",
      {
        "package.json":
          '{"devDependencies":{"eslint":"^9","@biomejs/biome":"2.1.2"}}',
      },
      Applicable,
    ],
    [
      "a flat config alone: no locked ESLint to run",
      { "package.json": "{}", "eslint.config.mjs": "export default [];\n" },
      NotApplicable,
    ],
    [
      "a legacy config file alone",
      { "package.json": "{}", ".eslintrc.json": "{}\n" },
      NotApplicable,
    ],
    [
      "eslintConfig in package.json alone",
      { "package.json": '{"eslintConfig":{"root":true}}' },
      NotApplicable,
    ],
    [
      "biome.json alone",
      { "package.json": "{}", "biome.json": "{}\n" },
      NotApplicable,
    ],
    ["a manifest that is not JSON", { "package.json": "{" }, NotApplicable],
    [
      "a manifest Go cannot decode reads as no linter at all",
      { "package.json": '{"devDependencies":["eslint"],"eslintConfig":{}}' },
      NotApplicable,
    ],
  ];
  for (const [name, files, want] of cases) {
    test(name, (t) => {
      const proj = tree(t, files);
      const [got, reason] = impl("lint.existing").applicability(
        proj,
        packageContext(proj, "."),
      );
      assert.equal(got, want, reason);
      if (got === NotApplicable) {
        assert.notEqual(reason, "");
      }
    });
  }

  test("the project Context holds no package to lint", (t) => {
    const proj = tree(t, {
      "package.json": eslint,
      "eslint.config.js": "export default [];\n",
    });
    assert.equal(
      impl("lint.existing").applicability(proj, projectContext(proj))[0],
      NotApplicable,
    );
  });
});

test("ESLint as a dependency without any configuration is not applicable and says so", (t) => {
  const proj = tree(t, {
    "package.json": '{"devDependencies":{"eslint":"^10"}}',
    "index.js": "1;\n",
  });
  const [got, reason] = impl("lint.existing").applicability(
    proj,
    packageContext(proj, "."),
  );
  assert.equal(got, NotApplicable);
  assert.ok(reason.includes("ESLint is a dependency"), reason);
  assert.ok(reason.includes("no ESLint configuration"), reason);
});

describe("ESLint finds its flat config in the nearest ancestor inside the project", () => {
  const cases: [string, Record<string, string>, Applicability][] = [
    [
      "a config at the project root serves a nested package",
      {
        "package.json": '{"workspaces":["packages/*"]}',
        "eslint.config.js": "export default [];\n",
        "packages/a/package.json": eslint,
      },
      Applicable,
    ],
    [
      "a config in an intermediate folder serves a deeper package",
      {
        "package.json": "{}",
        "libs/eslint.config.mjs": "export default [];\n",
        "libs/a/package.json": eslint,
      },
      Applicable,
    ],
    [
      "a config of a sibling folder does not",
      {
        "package.json": "{}",
        "libs/b/eslint.config.js": "export default [];\n",
        "libs/a/package.json": eslint,
      },
      NotApplicable,
    ],
  ];
  for (const [name, files, want] of cases) {
    test(name, (t) => {
      const proj = tree(t, files);
      const c = proj.contexts.find(
        (x) =>
          x.package !== null &&
          x.package.path !== "." &&
          x.package.path.endsWith("/a"),
      );
      assert.ok(c);
      const [got, reason] = impl("lint.existing").applicability(proj, c);
      assert.equal(got, want, reason);
    });
  }
});

test("an ESLint config that is a link out of the project does not count, one inside does (spec 21)", (t) => {
  const dir = writeTree(t, {
    "package.json": eslint,
    "elsewhere.js": "export default [];\n",
  });
  const outside = join(tempDir(t), "outside.js");
  writeFileSync(outside, "export default [];\n");
  symlinkSync(outside, join(dir, "eslint.config.js"));
  symlinkSync("elsewhere.js", join(dir, "eslint.config.mjs"));
  const proj = discover(dir);
  const [got, reason] = impl("lint.existing").applicability(
    proj,
    packageContext(proj, "."),
  );
  assert.equal(got, Applicable, reason);

  rmSync(join(dir, "eslint.config.mjs"));
  const alone = discover(dir);
  const [got2, reason2] = impl("lint.existing").applicability(
    alone,
    packageContext(alone, "."),
  );
  assert.equal(got2, NotApplicable, reason2);
});

describe("ESLint finds its legacy config in the package folder or an ancestor inside the project (spec 18, L6)", () => {
  // The package is packages/a unless a case names another folder.
  const cases: [string, Record<string, string>, string, string][] = [
    [
      "the project root serves a nested package",
      {
        "package.json": "{}",
        ".eslintrc.json": "{}\n",
        "packages/a/package.json": eslint,
      },
      "packages/a",
      "../../.eslintrc.json",
    ],
    [
      "a folder two levels up serves a package",
      {
        "package.json": "{}",
        "libs/.eslintrc.yml": "root: true\n",
        "libs/x/a/package.json": eslint,
      },
      "libs/x/a",
      "../../.eslintrc.yml",
    ],
    [
      "the package's own config wins over one of an ancestor",
      {
        "package.json": "{}",
        ".eslintrc.json": "{}\n",
        "packages/a/.eslintrc.cjs": "module.exports = {};\n",
        "packages/a/package.json": eslint,
      },
      "packages/a",
      ".eslintrc.cjs",
    ],
    [
      "the nearest ancestor wins",
      {
        "package.json": "{}",
        ".eslintrc.json": "{}\n",
        "packages/.eslintrc.js": "module.exports = {};\n",
        "packages/a/package.json": eslint,
      },
      "packages/a",
      "../.eslintrc.js",
    ],
    [
      "the eslintConfig key of the package wins over a file of an ancestor",
      {
        "package.json": "{}",
        ".eslintrc.json": "{}\n",
        "packages/a/package.json":
          '{"devDependencies":{"eslint":"^9"},"eslintConfig":{"root":true}}',
      },
      "packages/a",
      "package.json",
    ],
  ];
  for (const [name, files, path, want] of cases) {
    test(name, (t) => {
      const proj = tree(t, files);
      const c = packageContext(proj, path);
      const [got, reason] = impl("lint.existing").applicability(proj, c);
      assert.equal(got, Applicable, reason);
      assert.ok(c.package);
      assert.equal(lintersOf(proj.root, c.package).legacyESLint, want);
    });
  }

  for (const name of [
    ".eslintrc",
    ".eslintrc.js",
    ".eslintrc.cjs",
    ".eslintrc.yaml",
    ".eslintrc.yml",
    ".eslintrc.json",
  ]) {
    test(`the exact name ${name} counts, in the package folder and in a parent`, (t) => {
      const proj = tree(t, {
        "package.json": "{}",
        [name]: "{}\n",
        "packages/a/package.json": eslint,
        "packages/b/package.json": eslint,
        "packages/b/x/y.js": "1;\n",
      });
      for (const [path, rel] of [
        [".", name],
        ["packages/a", `../../${name}`],
      ] as const) {
        const c = proj.contexts.find((x) => x.package?.path === path);
        assert.ok(c?.package);
        if (path === ".") {
          // The root package has no ESLint of its own.
          assert.equal(lintersOf(proj.root, c.package).legacyESLint, rel);
          continue;
        }
        assert.equal(
          impl("lint.existing").applicability(proj, c)[0],
          Applicable,
          name,
        );
        assert.equal(lintersOf(proj.root, c.package).legacyESLint, rel);
      }
      const own = tree(t, { "package.json": eslint, [name]: "{}\n" });
      assert.equal(
        impl("lint.existing").applicability(own, packageContext(own, "."))[0],
        Applicable,
        name,
      );
    });
  }

  test("a config above the project root is not looked for", (t) => {
    const outer = writeTree(t, {
      ".eslintrc.json": "{}\n",
      "project/package.json": eslint,
    });
    const proj = discover(join(outer, "project"));
    const [got, reason] = impl("lint.existing").applicability(
      proj,
      packageContext(proj, "."),
    );
    assert.equal(got, NotApplicable, reason);
    assert.ok(reason.includes("no ESLint configuration"), reason);
  });

  for (const [name, files] of [
    [".eslintrc.bak", { ".eslintrc.bak": "{}\n" }],
    [".eslintrc.old", { ".eslintrc.old": "{}\n" }],
    [".eslintrc.json.orig", { ".eslintrc.json.orig": "{}\n" }],
    [".eslintrc.d (a folder)", { ".eslintrc.d/base.json": "{}\n" }],
    [".eslintrc.bak in a parent folder", { "../.eslintrc.bak": "{}\n" }],
  ] as const) {
    test(`${name} is no configuration: the package reads as without any config`, (t) => {
      const proj = tree(t, {
        "package.json": "{}",
        "packages/a/package.json": eslint,
        ...Object.fromEntries(
          Object.entries(files).map(([k, v]) => [
            k.startsWith("../") ? k.slice(3) : `packages/a/${k}`,
            v,
          ]),
        ),
      });
      const c = packageContext(proj, "packages/a");
      assert.ok(c.package);
      const [got, reason] = impl("lint.existing").applicability(proj, c);
      assert.equal(got, NotApplicable, reason);
      assert.ok(reason.includes("no ESLint configuration"), reason);
      assert.equal(lintersOf(proj.root, c.package).legacyESLint, "");
    });
  }

  test("a flat config of the package wins over a legacy config of a parent folder", (t) => {
    const proj = tree(t, {
      "package.json": "{}",
      ".eslintrc.json": "{}\n",
      "packages/a/package.json": eslint,
      "packages/a/eslint.config.js": "export default [];\n",
    });
    const c = packageContext(proj, "packages/a");
    assert.ok(c.package);
    assert.equal(impl("lint.existing").applicability(proj, c)[0], Applicable);
    const l = lintersOf(proj.root, c.package);
    assert.equal(l.eslintConfigured, true);
    assert.equal(l.legacyESLint, "");
  });
});
