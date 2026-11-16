import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Actionlint } from "./actionlint.ts";
import { version } from "./all.ts";
import { DockerCLI } from "./dockercli.ts";
import { Hadolint } from "./hadolint.ts";
import { HelmRunner } from "./helm.ts";
import { Kubeconform } from "./kubeconform.ts";
import { Njsscan } from "./njsscan.ts";
import { OSVScanner } from "./osvscanner.ts";
import type { PinnedTool } from "./pinnedtool.ts";
import { Redocly } from "./redocly.ts";
import { ShellCheck } from "./shellcheck.ts";
import { imageRef, imageString, Table, tableLines } from "./toolset.ts";
import { Zizmor } from "./zizmor.ts";

// The table is asserted by its shape, never by its values: a bump of a pinned
// tag, digest or version must not fail a test here (spec 23, finding D13).

const sha256 = "[0-9a-f]{64}";
const exactVersion = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;
// A line is "key=value". Every kind of value that the table holds has one
// pattern, and a value that fits none of them fails the test.
const kinds: Record<string, RegExp> = {
  // an official image, pinned by the digest of its index
  image: new RegExp(`^[a-z0-9][a-z0-9./-]*:[A-Za-z0-9._-]+@sha256:${sha256}$`),
  // a release archive per architecture, each with its checksum
  release: new RegExp(
    `^helm ${exactVersion} license=\\S+( (amd64|arm64)=https://\\S+ sha256=${sha256})+$`,
  ),
  // plain files at a commit, each with its checksum
  files: new RegExp(
    `^kubernetes ${exactVersion}( \\S+\\.json=https://\\S+ sha256=${sha256})+$`,
  ),
  // an npm package at an exact version, with its integrity hash
  npm: new RegExp(
    `^\\S+@${exactVersion} license=\\S+ integrity=sha512-[A-Za-z0-9+/]+={0,2} scripts=(true|false)$`,
  ),
  // the checksum of the lockfile of the npm tools
  lockfile: new RegExp(`^${sha256}$`),
  // the checksum of the install recipe (spec 25, ticket 18)
  recipe: new RegExp(`^${sha256}$`),
  limits: /^\d+(\.\d+)? cpus, \d+ MB$/,
};

function kindOf(key: string): string {
  if (key === "helm") return "release";
  if (key === "kubernetes-schemas") return "files";
  if (key.startsWith("npm-tool/")) return "npm";
  if (key === "npm/lockfile") return "lockfile";
  if (key === "install/recipe") return "recipe";
  if (key === "limits" || key === "services/limits") return "limits";
  return "image";
}

function entries(): [key: string, value: string][] {
  return tableLines().map((l) => {
    const at = l.indexOf("=");
    return [l.slice(0, at), l.slice(at + 1)];
  });
}

test("every entry of the toolset table is pinned by digest, checksum or exact version", () => {
  const all = entries();
  assert.ok(all.length > 40, `only ${String(all.length)} entries`);
  for (const [key, value] of all) {
    const kind = kindOf(key);
    const pattern = kinds[kind];
    assert.ok(pattern, `no pattern for ${kind}`);
    assert.match(value, pattern, `${key} is not pinned like a ${kind}`);
  }
});

test("the table holds the entries the Checks run, each once and in order", () => {
  const keys = entries().map(([k]) => k);
  assert.deepEqual(keys, [...new Set(keys)], "a key occurs twice");
  const lines = tableLines();
  assert.deepEqual(
    lines,
    [...lines].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    "the lines are not sorted byte-wise",
  );
  const have = (prefix: string): number =>
    keys.filter((k) => k.startsWith(prefix)).length;
  assert.equal(have("node/"), 6, "Node images: three majors, two variants");
  assert.ok(have("npm-tool/") > 0, "no npm tool");
  assert.ok(have("service/") > 0, "no Service image");
  for (const key of [
    "alpine",
    "docker-cli",
    "gitleaks",
    "helm",
    "install/recipe",
    "kubernetes-schemas",
    "limits",
    "npm/lockfile",
    "services/limits",
  ]) {
    assert.ok(keys.includes(key), `the table lacks ${key}`);
  }
});

// The Report names a tool, its version and its image digest, and list-checks
// the tool and version, so every pinned tool needs all of them.
test("every pinned tool has the name, version and image the Report prints", () => {
  const tools: PinnedTool[] = [
    Actionlint,
    DockerCLI,
    Hadolint,
    HelmRunner,
    Kubeconform,
    Njsscan,
    OSVScanner,
    Redocly,
    ShellCheck,
    Zizmor,
  ];
  for (const t of tools) {
    assert.match(t.name, /^[a-z][a-z0-9-]*$/, "the tool name");
    assert.match(t.version, new RegExp(`^${exactVersion}$`), t.name);
    assert.ok(t.image.repo !== "", `${t.name} has no image repository`);
    assert.ok(t.image.tag !== "", `${t.name} has no image tag`);
    assert.match(t.image.digest, new RegExp(`^sha256:${sha256}$`), t.name);
  }
});

test("every file of the table is loaded by all.ts", () => {
  const dir = new URL(".", import.meta.url);
  const all = readFileSync(new URL("all.ts", dir), "utf8");
  const mentioned = [...all.matchAll(/^import "\.\/([a-z0-9_]+)\.ts";$/gm)].map(
    (m) => m[1],
  );
  const recording = readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !/\.test(util)?\.ts$/.test(f))
    .filter((f) => !["all.ts", "toolset.ts", "pinnedtool.ts"].includes(f))
    .filter((f) =>
      /\b(record|registerNPMTool)\(/.test(
        readFileSync(new URL(f, dir), "utf8"),
      ),
    )
    .map((f) => f.slice(0, -".ts".length));
  assert.ok(recording.length > 10, "found no files that record entries");
  for (const f of recording) {
    assert.ok(mentioned.includes(f), `all.ts does not import ${f}.ts`);
  }
});

// Each call makes a table of its own that holds only the entries the test
// records.
function tableOf(rows: [string, string][]): Table {
  const t = new Table();
  for (const [k, v] of rows) t.record(k, v);
  return t;
}

test("the toolset version is a short hash that changes with an entry and with nothing else", () => {
  const rows: [string, string][] = [
    ["a", "alpine:3@sha256:" + "1".repeat(64)],
    ["b", "node:24@sha256:" + "2".repeat(64)],
  ];
  const first = tableOf(rows);
  assert.match(first.version(), /^[0-9a-f]{12}$/);
  assert.equal(first.version(), first.version(), "reading changed it");

  const same = tableOf([...rows].reverse());
  assert.equal(
    same.version(),
    first.version(),
    "the order of recording changed the version",
  );

  const [a, b] = rows;
  assert.ok(a && b);
  const changedValue = tableOf([a, [b[0], "node:24@sha256:" + "3".repeat(64)]]);
  assert.notEqual(changedValue.version(), first.version(), "a new digest");
  const changedKey = tableOf([a, ["c", b[1]]]);
  assert.notEqual(changedKey.version(), first.version(), "a new key");
  const extra = tableOf([...rows, ["c", "one more"]]);
  assert.notEqual(extra.version(), first.version(), "an added entry");

  // And the real table has one version, which the Report carries.
  assert.match(version(), /^[0-9a-f]{12}$/);
  assert.equal(version(), version());
  assert.ok(extra.lines().includes("c=one more"));
});

test("an entry recorded twice is refused and names its key", () => {
  const t = tableOf([["node/24/debian", "node:24@sha256:" + "1".repeat(64)]]);
  assert.throws(
    () => {
      t.record("node/24/debian", "node:25@sha256:" + "2".repeat(64));
    },
    { message: "toolset: duplicate entry node/24/debian" },
  );
  assert.deepEqual(t.lines(), [
    "node/24/debian=node:24@sha256:" + "1".repeat(64),
  ]);
});

test("the lines are sorted byte-wise, as the Go build sorted them", () => {
  // U+FF5E (3 bytes in UTF-8, one UTF-16 unit) sorts before U+1F600 (4 bytes,
  // a surrogate pair) byte-wise, and after it in UTF-16 order.
  const t = tableOf([
    ["\u{1F600}", "emoji"],
    ["\uFF5E", "tilde"],
    ["a", "plain"],
  ]);
  assert.deepEqual(t.lines(), ["a=plain", "\uFF5E=tilde", "\u{1F600}=emoji"]);
});

test("an image is pulled by its digest and shown with its tag and digest", () => {
  const image = {
    repo: "node",
    tag: "24.1.0",
    digest: "sha256:" + "4".repeat(64),
  };
  assert.equal(imageRef(image), "node@sha256:" + "4".repeat(64));
  assert.equal(imageString(image), "node:24.1.0@sha256:" + "4".repeat(64));
});
