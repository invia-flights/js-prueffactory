// The one function that classes every entry of a lockfile (checks-find-what-
// they-say 06, X2): a registry package, a link, a local package, or a git or
// URL package.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyEntries,
  dependencyEntries,
  downloadedEntries,
  isDownloaded,
  linkTarget,
  localFolders,
} from "./classify.ts";
import { parseLock } from "./lockfile.ts";

function classesOf(
  packages: Record<string, unknown>,
): Record<string, string | undefined> {
  const lock = parseLock(
    Buffer.from(JSON.stringify({ lockfileVersion: 3, packages })),
  );
  return Object.fromEntries(classifyEntries(lock));
}

const registry = {
  version: "1.0.0",
  resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
  integrity: "sha512-x",
};

const cases: {
  name: string;
  packages: Record<string, unknown>;
  want: Record<string, string>;
}[] = [
  {
    name: "a package below node_modules is a registry package, and the root has no class",
    packages: { "": { name: "x" }, "node_modules/a": registry },
    want: { "node_modules/a": "registry" },
  },
  {
    name: "the link below node_modules is a link and its folder is a local package",
    packages: {
      "": {},
      "libs/shared-lib": { version: "1.0.0" },
      "node_modules/shared-lib": { resolved: "libs/shared-lib", link: true },
    },
    want: { "libs/shared-lib": "local", "node_modules/shared-lib": "link" },
  },
  {
    name: "a workspace folder is a local package",
    packages: {
      "": {},
      "packages/app": { version: "1.0.0" },
      "node_modules/app": { resolved: "packages/app", link: true },
    },
    want: { "packages/app": "local", "node_modules/app": "link" },
  },
  {
    name: "a folder outside the project, written with .. segments, is a local package",
    packages: {
      "": {},
      "../shared": { version: "1.0.0" },
      "node_modules/shared": { resolved: "../shared", link: true },
    },
    want: { "../shared": "local", "node_modules/shared": "link" },
  },
  {
    name: "a key that climbs out of node_modules with .. is the folder it names",
    packages: {
      "": {},
      "node_modules/../evil": { version: "1.0.0" },
      "libs/../node_modules/ok": registry,
    },
    want: {
      "node_modules/../evil": "local",
      "libs/../node_modules/ok": "registry",
    },
  },
  {
    name: "a link whose target entry is missing is a link and makes no local package",
    packages: {
      "": {},
      "node_modules/gone": { resolved: "libs/gone", link: true },
      "node_modules/a": registry,
    },
    want: { "node_modules/gone": "link", "node_modules/a": "registry" },
  },
  {
    name: "a package inside the node_modules of a local package is downloaded",
    packages: {
      "": {},
      "libs/shared-lib": { version: "1.0.0" },
      "libs/shared-lib/node_modules/dep": registry,
      "node_modules/shared-lib": { resolved: "libs/shared-lib", link: true },
    },
    want: {
      "libs/shared-lib": "local",
      "libs/shared-lib/node_modules/dep": "registry",
      "node_modules/shared-lib": "link",
    },
  },
  {
    name: "the target of a link below node_modules is no local package: npm ci installs it",
    packages: {
      "": {},
      "node_modules/store/a": { version: "1.0.0" },
      "node_modules/a": { resolved: "node_modules/store/a", link: true },
    },
    want: { "node_modules/store/a": "registry", "node_modules/a": "link" },
  },
  {
    name: "a link target written with ./ and a trailing slash still matches",
    packages: {
      "": {},
      "libs/x": { version: "1.0.0" },
      "node_modules/x": { resolved: "./libs/x/", link: true },
    },
    want: { "libs/x": "local", "node_modules/x": "link" },
  },
  {
    name: "git, ssh, bitbucket and plain URL packages are git or URL packages",
    packages: {
      "": {},
      "node_modules/g": {
        version: "1.0.0",
        resolved: "git+ssh://git@github.com/acme/g.git#0123456789abcdef",
      },
      "node_modules/s": { version: "1.0.0", resolved: "ssh://h/s" },
      "node_modules/b": { version: "1.0.0", resolved: "bitbucket:a/b" },
      "node_modules/u": {
        version: "1.0.0",
        resolved: "https://downloads.example.org/u-1.0.0.tgz",
      },
      "node_modules/f": { version: "1.0.0", resolved: "file:vendor/f.tgz" },
    },
    want: {
      "node_modules/g": "git-or-url",
      "node_modules/s": "git-or-url",
      "node_modules/b": "git-or-url",
      "node_modules/u": "git-or-url",
      "node_modules/f": "git-or-url",
    },
  },
  {
    name: "a tarball on a registry host with the usual path is a registry package, as is one without resolved",
    packages: {
      "": {},
      "node_modules/m": {
        version: "1.0.0",
        resolved: "https://mirror.example.net/m/-/m-1.0.0.tgz",
      },
      "node_modules/n": { version: "1.0.0" },
    },
    want: { "node_modules/m": "registry", "node_modules/n": "registry" },
  },
  {
    name: "an entry that a link points at but that downloads something is no local package",
    packages: {
      "": {},
      "packages/b": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/b/-/b-1.0.0.tgz",
      },
      "node_modules/a": { resolved: "packages/b", link: true },
      "node_modules/store/c": {
        version: "1.0.0",
        resolved: "git+ssh://git@github.com/acme/c.git#0123456789abcdef",
      },
      "node_modules/d": { resolved: "node_modules/store/c", link: true },
      "node_modules/store/e": { version: "1.0.0", integrity: "sha512-x" },
      "node_modules/f": { resolved: "node_modules/store/e", link: true },
      "vendor/g": { version: "1.0.0", resolved: "vendor/g-1.0.0.tgz" },
      "node_modules/h": { resolved: "vendor/g", link: true },
    },
    want: {
      "packages/b": "registry",
      "node_modules/a": "link",
      "node_modules/store/c": "git-or-url",
      "node_modules/d": "link",
      "node_modules/store/e": "registry",
      "node_modules/f": "link",
      "vendor/g": "registry",
      "node_modules/h": "link",
    },
  },
  {
    name: "a folder named node_modules as the last segment is no package below node_modules",
    packages: { "": {}, "libs/node_modules": { version: "1.0.0" } },
    want: { "libs/node_modules": "local" },
  },
];

for (const c of cases) {
  test(`classifyEntries: ${c.name}`, () => {
    assert.deepEqual(classesOf(c.packages), c.want);
  });
}

test("classifyEntries: a link that points at itself or in a circle makes no loop", () => {
  const got = classesOf({
    "": {},
    "node_modules/a": { resolved: "node_modules/b", link: true },
    "node_modules/b": { resolved: "node_modules/a", link: true },
    "node_modules/c": { resolved: "node_modules/c", link: true },
  });

  assert.deepEqual(got, {
    "node_modules/a": "link",
    "node_modules/b": "link",
    "node_modules/c": "link",
  });
});

test("linkTarget: names the folder a link points at, as a lockfile key", () => {
  const lock = parseLock(
    Buffer.from(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": {},
          "node_modules/a": { resolved: "libs/a", link: true },
          "node_modules/b": { resolved: "./libs//b/", link: true },
          "node_modules/c": { resolved: "../c", link: true },
          "node_modules/d": { resolved: "libs/../../d", link: true },
          "node_modules/e": { link: true },
          "node_modules/f": { resolved: "https://h/f", link: true },
        },
      }),
    ),
  );
  const target = (key: string): string | null => {
    const e = lock.packages.get(key);
    assert.ok(e);
    return linkTarget(e);
  };

  assert.equal(target("node_modules/a"), "libs/a");
  assert.equal(target("node_modules/b"), "libs/b");
  assert.equal(target("node_modules/c"), "../c");
  assert.equal(target("node_modules/d"), "../d");
  assert.equal(target("node_modules/e"), null);
  assert.equal(target("node_modules/f"), null);
});

test("localFolders holds the folders of the project and never an entry below node_modules, whatever links to it or records", () => {
  const lock = parseLock(
    Buffer.from(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": {},
          "libs/shared-lib": { version: "1.0.0" },
          "../outside": { version: "1.0.0" },
          "node_modules/lodash": { version: "4.17.20" },
          "node_modules/alias": { resolved: "node_modules/lodash", link: true },
          "libs/shared-lib/node_modules/inner": { version: "1.0.0" },
          "node_modules/shared-lib": {
            resolved: "libs/shared-lib",
            link: true,
          },
        },
      }),
    ),
  );

  assert.deepEqual([...localFolders(lock)].sort(), [
    "../outside",
    "libs/shared-lib",
  ]);
});

const mixed = {
  "": { name: "x" },
  "node_modules/b": { version: "1.0.0", resolved: "https://h/b/-/b-1.0.0.tgz" },
  "libs/lib": { version: "1.0.0" },
  "node_modules/lib": { resolved: "libs/lib", link: true },
  "node_modules/a": registry,
  "node_modules/g": {
    version: "1.0.0",
    resolved: "git+ssh://git@github.com/acme/g.git#0123456789abcdef",
  },
};

test("dependencyEntries lists every entry but the root and the links, in byte order, with its class", () => {
  const lock = parseLock(
    Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: mixed })),
  );

  assert.deepEqual(
    dependencyEntries(lock).map((d) => [d.key, d.class, d.entry.version]),
    [
      ["libs/lib", "local", "1.0.0"],
      ["node_modules/a", "registry", "1.0.0"],
      ["node_modules/b", "registry", "1.0.0"],
      ["node_modules/g", "git-or-url", "1.0.0"],
    ],
  );
  assert.equal(dependencyEntries(lock), dependencyEntries(lock));
});

test("downloadedEntries leaves out the local packages: npm ci fetches what is left", () => {
  const lock = parseLock(
    Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: mixed })),
  );

  assert.deepEqual(
    downloadedEntries(lock).map((d) => d.key),
    ["node_modules/a", "node_modules/b", "node_modules/g"],
  );
  assert.equal(isDownloaded("registry"), true);
  assert.equal(isDownloaded("git-or-url"), true);
  assert.equal(isDownloaded("local"), false);
  assert.equal(isDownloaded("link"), false);
  assert.equal(isDownloaded(undefined), false);
});
