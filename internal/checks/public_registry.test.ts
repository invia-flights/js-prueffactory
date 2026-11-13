import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { parseLock } from "../lockfile/lockfile.ts";
import { impl, writeTree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import {
  isPublicRegistryHost,
  noScopeRegistries,
  scopeRegistries,
} from "./public_registry.ts";
import {
  notCoveredPackages,
  notCoveringLimitation,
} from "./security_dependencies_osv.ts";

// The public registry has two official host names, and every Check that asks
// whether a host is the public registry gets the same answer (spec 19, X14).

test("the registry-data helper of the container names the same two hosts as the tool", () => {
  const source = readFileSync(
    new URL("./js/registry-data.js", import.meta.url),
    "utf8",
  );
  const listed = /const publicHosts = new Set\(\[([^\]]*)\]\)/.exec(
    source,
  )?.[1];
  assert.ok(listed, "the helper has no publicHosts");
  const hosts = [...listed.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");

  assert.deepEqual(hosts.sort(), [
    "registry.npmjs.org",
    "registry.yarnpkg.com",
  ]);
  for (const host of hosts) {
    assert.equal(isPublicRegistryHost(host), true, host);
  }
});

const lockfile = `{"lockfileVersion": 3, "packages": {"": {},
  "node_modules/npmjs": {"version": "1.0.0", "resolved": "https://registry.npmjs.org/npmjs/-/npmjs-1.0.0.tgz", "integrity": "sha512-x"},
  "node_modules/yarnpkg": {"version": "1.0.0", "resolved": "https://registry.yarnpkg.com/yarnpkg/-/yarnpkg-1.0.0.tgz", "integrity": "sha512-x"},
  "node_modules/upper": {"version": "1.0.0", "resolved": "https://REGISTRY.YARNPKG.COM/upper/-/upper-1.0.0.tgz", "integrity": "sha512-x"},
  "node_modules/other": {"version": "1.0.0", "resolved": "https://registry.example.invalid/other/-/other-1.0.0.tgz", "integrity": "sha512-x"}}}`;

async function integrityFindings(
  t: TestContext,
): Promise<{ resolvedHosts: string[]; res: Result }> {
  const dir = writeTree(t, {
    "package.json": '{"name": "x"}',
    "package-lock.json": lockfile,
  });
  const proj = discover(dir);
  const context = proj.contexts[1];
  assert.ok(context);
  const res = await impl("security.integrity").run(
    new AbortController().signal,
    new Input({
      project: proj,
      context,
      originalPath: "/original",
      snapshotDir: dir,
    }),
  );
  assert.ok(res);
  const resolvedHosts = (res.findings ?? [])
    .filter((f) => f.rule_id === "resolved-unexpected-host")
    .map((f) => /`node_modules\/([^`]*)`/.exec(f.message)?.[1] ?? "");
  return { resolvedHosts, res };
}

test("security.integrity and security.dependencies both read the registry's second official host as the public registry", async (t) => {
  const { resolvedHosts } = await integrityFindings(t);
  const lock = parseLock(Buffer.from(lockfile));

  const notTrusted = resolvedHosts.sort();
  const notCovered = notCoveredPackages(lock).map((k) =>
    k.replace("node_modules/", ""),
  );

  assert.deepEqual(notTrusted, ["other"]);
  assert.deepEqual(notCovered, ["other"]);
  assert.equal(
    notCoveringLimitation(lock, "package-lock.json", "security.dependencies")
      ?.message,
    "1 package of the lockfile come from registry.example.invalid, which the advisory data does not cover, so a scan that finds nothing says nothing about them.",
  );
});

// The Go build compared the host of a `resolved` value as it stood, so it
// counted REGISTRY.NPMJS.ORG as another registry (the entry `upper` of the
// first coverage case of security-oracle.json, dropped for spec 19, X14). A
// host name has no case, so it is the public registry here.
test("the packages that the advisory data does not cover, with an upper-case public host among them", () => {
  const lock = parseLock(
    Buffer.from(`{"lockfileVersion": 3, "packages": {"": {},
    "node_modules/public": {"version": "1.0.0", "resolved": "https://registry.npmjs.org/public/-/public-1.0.0.tgz"},
    "node_modules/@acme/a": {"version": "2.0.0", "resolved": "https://deploy:s3cret-token@registry.example.invalid:8443/@acme/a/-/a-2.0.0.tgz?token=abc"},
    "node_modules/@acme/b": {"version": "2.0.0", "resolved": "https://registry.example.invalid/@acme/b/-/b-2.0.0.tgz"},
    "node_modules/fromgit": {"version": "1.0.0", "resolved": "git+ssh://git@github.com/x/fromgit.git#abc"},
    "node_modules/scp": {"version": "1.0.0", "resolved": "git@gitlab.example:x/scp.git"},
    "node_modules/mirror": {"version": "1.0.0", "resolved": "https://registry.yarnpkg.com/mirror/-/mirror-1.0.0.tgz"},
    "node_modules/lookalike": {"version": "1.0.0", "resolved": "https://registry.npmjs.org.evil.invalid/x.tgz"},
    "node_modules/withauth": {"version": "1.0.0", "resolved": "https://user@registry.npmjs.org/withauth/-/withauth-1.0.0.tgz"},
    "node_modules/upper": {"version": "1.0.0", "resolved": "https://REGISTRY.NPMJS.ORG/u/-/u-1.0.0.tgz"},
    "node_modules/ipv6": {"version": "1.0.0", "resolved": "https://[::1]:8080/x.tgz"},
    "node_modules/bad": {"version": "1.0.0", "resolved": "https://h/%zz"},
    "node_modules/html": {"version": "1.0.0", "resolved": "https://a<b>.example/x.tgz"},
    "node_modules/linked": {"resolved": "packages/linked", "link": true},
    "node_modules/nowhere": {"version": "1.0.0"}}}`),
  );

  assert.deepEqual(notCoveredPackages(lock), [
    "node_modules/@acme/a",
    "node_modules/@acme/b",
    "node_modules/bad",
    "node_modules/fromgit",
    "node_modules/html",
    "node_modules/ipv6",
    "node_modules/lookalike",
    "node_modules/scp",
  ]);
  assert.equal(
    notCoveringLimitation(
      lock,
      "sub/package-lock.json",
      "security.dependencies",
    )?.message,
    "8 packages of the lockfile come from (host with unusual characters), github.com, other sources, registry.example.invalid, registry.npmjs.org.evil.invalid, which the advisory data does not cover, so a scan that finds nothing says nothing about them.",
  );
});

test("a host is the public registry by its two official names, in any case, and by nothing near them", () => {
  for (const host of [
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "Registry.NPMJS.org",
    "REGISTRY.YARNPKG.COM",
  ]) {
    assert.equal(isPublicRegistryHost(host), true, host);
  }
  for (const host of [
    "",
    "npmjs.org",
    "registry.npmjs.org.evil.invalid",
    "registry.npmjs.org:8443",
    "xregistry.yarnpkg.com",
    "registry.npmjs.orgK",
  ]) {
    assert.equal(isPublicRegistryHost(host), false, host);
  }
});

test("an entry without resolved under a mapped scope names the host of that scope's registry", () => {
  const lock = parseLock(
    Buffer.from(
      `{"lockfileVersion": 3, "packages": {"": {},
        "node_modules/@acme/core": {"version": "1.0.0"},
        "node_modules/@acme/with-alias": {"name": "@beta/real", "version": "1.0.0"},
        "node_modules/plain": {"version": "1.0.0"}}}`,
    ),
  );
  const scopes = scopeRegistries([
    { key: "@acme:registry", value: "https://npm.acme-private.example/" },
    { key: "@beta:registry", value: "https://registry.npmjs.org/" },
    { key: "registry", value: "https://other.example/" },
  ]);

  assert.deepEqual(notCoveredPackages(lock, scopes), [
    "node_modules/@acme/core",
  ]);
  assert.deepEqual(notCoveredPackages(lock, noScopeRegistries), []);
});

test("a scope set twice counts as private when either setting is not the public registry", () => {
  const scopes = scopeRegistries([
    { key: "@a:registry", value: "https://npm.acme-private.example/" },
    { key: "@a:registry", value: "https://registry.npmjs.org/" },
    { key: "@b:registry", value: "https://registry.npmjs.org/" },
    { key: "@b:registry", value: "https://npm.acme-private.example/" },
    { key: "@c:registry", value: "not a url" },
  ]);

  assert.deepEqual(
    [...scopes],
    [
      ["@a", "npm.acme-private.example"],
      ["@b", "npm.acme-private.example"],
      ["@c", ""],
    ],
  );
});
