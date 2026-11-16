// Seam A without Docker (spec 17, ticket 19, finding G3): every member of a
// pnpm or Yarn workspace is reported as `unsupported` with the name of its
// package manager, and a package outside the workspace stays an npm package.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
  rowOf,
} from "./listchecks.testutil.ts";

const lock = '{"lockfileVersion":3,"packages":{}}';

/** memberFiles is a package with sources and tests, so every install Check applies. */
function memberFiles(
  dir: string,
  dependencies: Record<string, string> = {},
): Record<string, string> {
  return {
    [`${dir}/package.json`]: JSON.stringify({
      name: "member",
      scripts: { test: "mocha" },
      dependencies,
      devDependencies: { mocha: "10.0.0" },
    }),
    [`${dir}/src/index.js`]: "module.exports = 1;\n",
    [`${dir}/test/a.test.js`]: "",
  };
}

const globs = (...patterns: string[]): string =>
  `packages:\n${patterns.map((p) => `  - "${p}"`).join("\n")}\n`;

/**
 * installReason is the reason that package.install shows for the package at
 * path, which it shows as unsupported.
 */
async function installReason(
  t: TestContext,
  files: Record<string, string>,
  path: string,
): Promise<string> {
  const l = await listChecksJSON(t, projectWith(t, files), "--format", "json");
  const [state, reason] = applicabilityAt(
    l,
    "package.install",
    "package",
    path,
  );
  assert.equal(state, "unsupported", reason);
  return reason;
}

describe("a member of a pnpm workspace", () => {
  const cases: [string, Record<string, string>, string][] = [
    [
      "named by pnpm-workspace.yaml and with a workspace: dependency",
      {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": globs("packages/*"),
        ...memberFiles("packages/a", { b: "workspace:*" }),
      },
      "packages/a",
    ],
    [
      "named by pnpm-workspace.yaml and without a workspace: dependency",
      {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": globs("packages/*"),
        ...memberFiles("packages/a"),
      },
      "packages/a",
    ],
    [
      "with a workspace: dependency and no workspace file in reach",
      {
        "package.json": '{"name":"root"}',
        "package-lock.json": lock,
        ...memberFiles("packages/a", { b: "workspace:^1.0.0" }),
      },
      "packages/a",
    ],
    [
      "with a workspace: dependency in devDependencies",
      {
        "package.json": '{"name":"root"}',
        ...memberFiles("packages/a"),
        "packages/a/package.json": JSON.stringify({
          name: "a",
          devDependencies: { b: "workspace:*" },
        }),
      },
      "packages/a",
    ],
    [
      "named by a workspace file two folders up",
      {
        "package.json": '{"name":"root"}',
        "mono/pnpm-workspace.yaml": globs("apps/*"),
        ...memberFiles("mono/apps/api"),
      },
      "mono/apps/api",
    ],
    [
      "named by a glob with ** and a negated glob left out",
      {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": globs("libs/**", "!libs/old/**"),
        ...memberFiles("libs/x/y"),
      },
      "libs/x/y",
    ],
  ];
  for (const [name, files, path] of cases) {
    test(`${name} is unsupported and the reason names pnpm`, async (t) => {
      const reason = await installReason(t, files, path);
      assert.match(reason, /pnpm/);
      assert.doesNotMatch(reason, /\bnpm workspace/);
    });
  }

  test("a member with its own npm lockfile is still a pnpm member when the workspace file names it", async (t) => {
    const reason = await installReason(
      t,
      {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": globs("packages/*"),
        ...memberFiles("packages/a"),
        "packages/a/package-lock.json": lock,
      },
      "packages/a",
    );
    assert.match(reason, /pnpm/);
  });

  test("every Check that needs an install shows the reason of package.install", async (t) => {
    const l = await listChecksJSON(
      t,
      projectWith(t, {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": globs("packages/*"),
        ...memberFiles("packages/a", { b: "workspace:*" }),
      }),
      "--format",
      "json",
    );
    const want = applicabilityAt(
      l,
      "package.install",
      "package",
      "packages/a",
    )[1];
    assert.match(want, /pnpm/);
    for (const id of [
      "security.dependencies",
      "tests.existing",
      "tests.coverage",
      "runtime.warnings",
      "types.javascript",
      "quality.unused",
      "modules.cycles",
      "deps.tree",
      "tests.flaky",
      "runtime.unhandled-rejections",
      "types.strictness",
      "lint.typed",
      "sbom.generate",
    ]) {
      const [state, reason] = applicabilityAt(l, id, "package", "packages/a");
      assert.equal(`${id}: ${state}: ${reason}`, `${id}: unsupported: ${want}`);
    }
  });
});

describe("a package that no pnpm sign reaches stays an npm package", () => {
  test("outside the globs of the workspace file, with its own npm lockfile", async (t) => {
    const l = await listChecksJSON(
      t,
      projectWith(t, {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": globs("packages/*"),
        ...memberFiles("packages/a"),
        ...memberFiles("tools/own"),
        "tools/own/package-lock.json": lock,
      }),
      "--format",
      "json",
    );
    assert.deepEqual(
      applicabilityAt(l, "package.install", "package", "tools/own"),
      ["applicable", ""],
    );
    assert.match(
      applicabilityAt(l, "package.install", "package", "packages/a")[1],
      /pnpm/,
    );
  });

  test("a folder that a negated glob takes out again", async (t) => {
    const l = await listChecksJSON(
      t,
      projectWith(t, {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": globs("packages/*", "!packages/legacy"),
        ...memberFiles("packages/legacy"),
        "packages/legacy/package-lock.json": lock,
      }),
      "--format",
      "json",
    );
    assert.deepEqual(
      applicabilityAt(l, "package.install", "package", "packages/legacy"),
      ["applicable", ""],
    );
  });

  test("a workspace file in a sibling folder does not reach the package", async (t) => {
    const l = await listChecksJSON(
      t,
      projectWith(t, {
        "package.json": '{"name":"root"}',
        "other/pnpm-workspace.yaml": globs("packages/*"),
        ...memberFiles("packages/a"),
        "packages/a/package-lock.json": lock,
      }),
      "--format",
      "json",
    );
    assert.deepEqual(
      applicabilityAt(l, "package.install", "package", "packages/a"),
      ["applicable", ""],
    );
  });
});

describe("a pnpm-workspace.yaml that names no packages", () => {
  const bad: [string, string][] = [
    ["is not YAML", "packages: [unclosed\n  - : :\n\t\tx"],
    ["is empty", ""],
    ["holds a list", "- a\n- b\n"],
    ["holds a string for packages", "packages: packages/*\n"],
    ["holds a mapping for packages", "packages:\n  a: b\n"],
    [
      "holds non-strings in packages",
      "packages:\n  - [a]\n  - {b: c}\n  - 3\n",
    ],
    ["holds only settings", "onlyBuiltDependencies:\n  - esbuild\n"],
    ["is an alias", "a: &x [packages/*]\npackages: *x\n"],
  ];
  for (const [name, content] of bad) {
    test(`${name}: list-checks goes on and the package is judged by its other signs`, async (t) => {
      const files = {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": content,
        ...memberFiles("packages/a"),
        "packages/a/package-lock.json": lock,
      };
      assert.deepEqual(
        applicabilityAt(
          await listChecksJSON(t, projectWith(t, files), "--format", "json"),
          "package.install",
          "package",
          "packages/a",
        ),
        ["applicable", ""],
      );
    });
  }

  test("the package keeps the other signs that say pnpm", async (t) => {
    const reason = await installReason(
      t,
      {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml": "packages: [unclosed",
        ...memberFiles("packages/a", { b: "workspace:*" }),
      },
      "packages/a",
    );
    assert.match(reason, /pnpm/);
  });
});

describe("a member of a Yarn workspace", () => {
  test("says Yarn workspace, not npm workspace", async (t) => {
    const reason = await installReason(
      t,
      {
        "package.json": '{"name":"root","workspaces":["packages/*"]}',
        "yarn.lock": "# yarn lockfile v1\n",
        ...memberFiles("packages/a"),
      },
      "packages/a",
    );
    assert.equal(
      reason,
      "the package is a member of the Yarn workspace of the project root, and js-prueffactory does not support Yarn workspaces",
    );
  });

  test("a Yarn root named by the packageManager field counts too", async (t) => {
    const reason = await installReason(
      t,
      {
        "package.json":
          '{"name":"root","packageManager":"yarn@4.1.0","workspaces":{"packages":["packages/*"]}}',
        ...memberFiles("packages/a"),
      },
      "packages/a",
    );
    assert.match(reason, /member of the Yarn workspace of the project root/);
  });

  test("a member of an npm workspace keeps the text it had", async (t) => {
    const reason = await installReason(
      t,
      {
        "package.json": '{"name":"root","workspaces":["packages/*"]}',
        "package-lock.json": lock,
        ...memberFiles("packages/a"),
      },
      "packages/a",
    );
    assert.equal(
      reason,
      "the package is a member of the npm workspace of the project root, and js-prueffactory does not support npm workspaces",
    );
  });

  test("a member of a workspace that sits in a folder names the folder", async (t) => {
    const reason = await installReason(
      t,
      {
        "package.json": '{"name":"root"}',
        "tools/package.json": '{"name":"tools","workspaces":["p/*"]}',
        "tools/yarn.lock": "",
        ...memberFiles("tools/p/a"),
      },
      "tools/p/a",
    );
    assert.match(reason, /member of the Yarn workspace of tools,/);
  });

  test("the root of the workspace still says that it uses yarn", async (t) => {
    const l = await listChecksJSON(
      t,
      projectWith(t, {
        "package.json": '{"name":"root","workspaces":["packages/*"]}',
        "yarn.lock": "# yarn lockfile v1\n",
        ...memberFiles("packages/a"),
      }),
      "--format",
      "json",
    );
    assert.match(
      rowOf(l, "package.install").applicability.find((x) => x.path === ".")
        ?.reason ?? "",
      /the package uses yarn \(yarn\.lock\)/,
    );
  });
});

describe("a pnpm-workspace.yaml over 1 MiB", () => {
  test("is not read, and each package below it says so in a Limitation", async (t) => {
    const l = await listChecksJSON(
      t,
      projectWith(t, {
        "package.json": '{"name":"root"}',
        "pnpm-workspace.yaml":
          globs("packages/*") + `# ${"x".repeat(1 << 20)}\n`,
        ...memberFiles("packages/a"),
        "packages/a/package-lock.json": lock,
      }),
      "--format",
      "json",
    );
    assert.deepEqual(
      applicabilityAt(l, "package.install", "package", "packages/a"),
      ["applicable", ""],
    );
    const c = l.contexts.find((x) => x.path === "packages/a");
    assert.ok(c, "no Context for packages/a");
    assert.deepEqual(
      c.limitations.map((x) => x.reason_code),
      ["files_too_large_to_read"],
    );
    assert.match(
      c.limitations.at(0)?.message ?? "",
      /pnpm-workspace\.yaml.*1 MiB/,
    );
  });
});
