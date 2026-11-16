// What .github/workflows/ci.yml proves, stated from the outside: the platforms
// that the README's Requirements section says CI covers. The workflow is read
// as text; nothing here runs a CI system.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { unmarshal } from "../internal/yamlv3/yaml.ts";

const root = join(import.meta.dirname, "..");

type Plain =
  string | number | boolean | null | Plain[] | { [k: string]: Plain };

/** plain turns the decoded document into objects and arrays. */
function plain(v: unknown): Plain {
  if (v instanceof Map) {
    const o: Record<string, Plain> = {};
    for (const [k, x] of v) {
      o[String(k)] = plain(x);
    }
    return o;
  }
  if (Array.isArray(v)) {
    return v.map(plain);
  }
  return typeof v === "bigint" ? Number(v) : (v as Plain);
}

function str(v: Plain | undefined): string {
  assert.equal(typeof v, "string");
  return v as string;
}

function object(v: Plain | undefined): Record<string, Plain> {
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v));
  return v;
}

function array(v: Plain | undefined): Plain[] {
  assert.ok(Array.isArray(v));
  return v;
}

const text = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const jobs = object(
  object(plain(unmarshal(Buffer.from(text), { kind: "any" }))).jobs,
);

function matrixOf(job: string): Record<string, Plain>[] {
  const strategy = object(object(jobs[job]).strategy);
  assert.equal(strategy["fail-fast"], false, `${job}: fail-fast is off`);
  return array(object(strategy.matrix).include).map(object);
}

function stepsOf(job: string): Record<string, Plain>[] {
  return array(object(jobs[job]).steps).map(object);
}

/** oldestNode is the exact version that "engines" in package.json accepts. */
function oldestNode(): string {
  const pkg = object(
    plain(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))),
  );
  const range = str(object(pkg.engines).node);
  const m = /^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range);
  assert.ok(m, `engines.node ${range} is a plain ">=" range`);
  return `${m[1] ?? ""}.${m[2] ?? "0"}.${m[3] ?? "0"}`;
}

test("the Docker tests run on amd64 and on GitHub's arm64 Linux runner, and on no macOS runner", () => {
  const matrix = matrixOf("docker-test");
  assert.deepEqual(
    matrix.map((e) => [e.arch, e.runner]),
    [
      ["amd64", "ubuntu-latest"],
      ["arm64", "ubuntu-24.04-arm"],
    ],
  );
});

test("the fast tests run on Node 24 and 26, on the oldest Node that engines accepts and on macOS", () => {
  const matrix = matrixOf("test");
  const cells = matrix.map((e) => `${str(e.runner)} ${str(e.node)}`);
  assert.deepEqual(cells.sort(), [
    "macos-latest 24",
    "ubuntu-latest 24",
    `ubuntu-latest ${oldestNode()}`,
    "ubuntu-latest 26",
  ]);
});

test("the three development commands run once each, on the oldest Node only", () => {
  const oldest = matrixOf("test").filter((e) => e.oldest === true);
  assert.deepEqual(
    oldest.map((e) => e.node),
    [oldestNode()],
  );
  const step = stepsOf("test").find((s) => s.if === "matrix.oldest");
  assert.ok(step, "a step runs only when matrix.oldest is set");
  const script = str(step.run);
  for (const command of [
    "dev/reportcheck/main.ts",
    "dev/toolsetupdate/main.ts",
    "dev/pack/main.ts",
  ]) {
    assert.equal(script.split(command).length - 1, 1, command);
  }
  // The step must not need the network: a registry hiccup would block publish.
  assert.doesNotMatch(script, /toolsetupdate\/main\.ts +-dry-run/);
  assert.match(
    script,
    /toolsetupdate\/main\.ts -dir "\$RUNNER_TEMP\/no-toolset"/,
    "the guard is proved with a folder that does not exist",
  );
  assert.match(script, /test "\$code" -eq 2/);
  assert.match(script, /grep -q '\^toolsetupdate: '/);
});

test("no job but the fast tests uses a macOS runner", () => {
  const macJobs = Object.entries(jobs).filter(([, job]) =>
    JSON.stringify(job).includes("macos"),
  );
  assert.deepEqual(
    macJobs.map(([name]) => name),
    ["test"],
  );
});
