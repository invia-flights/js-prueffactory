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
import { tableLines } from "./toolset.ts";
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
  limits: /^\d+(\.\d+)? cpus, \d+ MB$/,
};

function kindOf(key: string): string {
  if (key === "helm") return "release";
  if (key === "kubernetes-schemas") return "files";
  if (key.startsWith("npm-tool/")) return "npm";
  if (key === "npm/lockfile") return "lockfile";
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

// A query string on the import gives each call its own copy of the module, so
// each copy holds only the entries the test records.
async function tableOf(
  name: string,
  rows: [string, string][],
): Promise<{ version: () => string; lines: () => string[] }> {
  const m = (await import(
    `./toolset.ts?${name}`
  )) as typeof import("./toolset.ts");
  for (const [k, v] of rows) m.record(k, v);
  return { version: m.version, lines: m.tableLines };
}

test("the toolset version is a short hash that changes with an entry and with nothing else", async () => {
  const rows: [string, string][] = [
    ["a", "alpine:3@sha256:" + "1".repeat(64)],
    ["b", "node:24@sha256:" + "2".repeat(64)],
  ];
  const first = await tableOf("first", rows);
  assert.match(first.version(), /^[0-9a-f]{12}$/);
  assert.equal(first.version(), first.version(), "reading changed it");

  const same = await tableOf("same", [...rows].reverse());
  assert.equal(
    same.version(),
    first.version(),
    "the order of recording changed the version",
  );

  const [a, b] = rows;
  assert.ok(a && b);
  const changedValue = await tableOf("value", [
    a,
    [b[0], "node:24@sha256:" + "3".repeat(64)],
  ]);
  assert.notEqual(changedValue.version(), first.version(), "a new digest");
  const changedKey = await tableOf("key", [a, ["c", b[1]]]);
  assert.notEqual(changedKey.version(), first.version(), "a new key");
  const extra = await tableOf("extra", [...rows, ["c", "one more"]]);
  assert.notEqual(extra.version(), first.version(), "an added entry");

  // And the real table has one version, which the Report carries.
  assert.match(version(), /^[0-9a-f]{12}$/);
  assert.equal(version(), version());
  assert.ok(extra.lines().includes("c=one more"));
});
