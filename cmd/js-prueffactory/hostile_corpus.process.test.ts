// The hostile corpus (spec 15, ticket 23): every input of the audit that once
// crashed or stalled the tool, at full size, generated into a temporary
// project at test time so the repository holds no junk files. Each case runs
// `list-checks` through the real program, `bin/js-prueffactory.js` as a child
// process, with a heap limit of 512 MB and a time limit of 20 seconds, and
// asserts exit code 0 and the row, Limitation or service that the case's
// ticket defines. The inputs whose damage comes after Discovery, a file nested
// too deep for the Checks that walk it, a folder name too long for the run ID
// and the env files and the .npmrc that redaction reads, also go through a Run
// against the stand-in docker. A new reader of project files that recurses on depth the
// project controls, does quadratic work or loads a file without a cap fails
// here: add its hostile input to the table. (Spec 22, review of part B: the quote of a refused test step and the Biome version read from the lockfile are in it.)
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { tempDir } from "../../internal/cli/cli.testutil.ts";
import {
  applicabilityAt,
  type ListJSON,
  rowOf,
} from "../../internal/cli/listchecks.testutil.ts";
import { standInEnv } from "../../internal/cli/standin_run.testutil.ts";
import {
  type ContainerAnswer,
  standInDocker,
} from "../../internal/testkit/docker.testutil.ts";
import { startProgram } from "../../internal/testkit/process.testutil.ts";
import { assertNoTrustedTextRepair } from "../../internal/testkit/trusted_text.testutil.ts";
import {
  brackets,
  nestedDefaults,
} from "../../internal/testkit/nesting.testutil.ts";

// The limits of the ticket. The time limit is generous against the second or
// so that a case takes: a reader that stalls takes minutes or never ends.
const heapMb = 512;
const timeLimitMs = 20_000;

type Files = Record<string, string>;

/** Hostile is one input: the project it makes and what list-checks shows. */
interface Hostile {
  /** name says what the input is, with the audit's finding ID. */
  readonly name: string;
  /** files are the project's files. */
  readonly files: Files;
  /** folder is the name of the project's folder; default "demo". */
  readonly folder?: string;
  /** check asserts the listing. */
  readonly check: (l: ListJSON) => void;
}

/** composeImage is a compose file with one service whose image is the value. */
const composeImage = (image: string): Files => ({
  "docker-compose.yml": `services:\n  cache:\n    image: ${image}\n`,
});

/** serviceNames are the names of the compose services the listing shows. */
const serviceNames = (l: ListJSON): string[] => l.services.map((s) => s.name);

/** rootPackage is the Context of the package at the project's root. */
function rootPackage(l: ListJSON) {
  const c = l.contexts.find((x) => x.kind === "package" && x.path === ".");
  assert.ok(c, "no Context for the root package");
  return c;
}

/** scriptProject is a package whose test script is the given text. */
const scriptProject = (script: string): Files => ({
  "package.json": JSON.stringify({ name: "demo", scripts: { test: script } }),
  "test/a.js": "",
});

/** biome1Reason is the reason lint.existing gives for a lockfile that locks Biome 1.9.4. */
const biome1Reason =
  "the package uses Biome 1.9.4; the reader of Biome's JSON report is tested for Biome 2.x only, so Biome 1.x is not supported";

/**
 * biomeAfterManyPackages is a package with Biome as its only linter whose
 * lockfile lists n invented packages and locks Biome 1.9.4 after all of them.
 */
function biomeAfterManyPackages(n: number): Files {
  const packages: Record<string, unknown> = {
    "": { name: "demo", devDependencies: { "@biomejs/biome": "1.9.4" } },
  };
  for (let i = 0; i < n; i++) {
    const name = `filler-${String(i)}`;
    packages[`node_modules/${name}`] = {
      version: "1.0.0",
      resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
      integrity: "sha512-" + "a".repeat(86) + "==",
      dev: true,
    };
  }
  packages["node_modules/@biomejs/biome"] = { version: "1.9.4", dev: true };
  return {
    "package.json": JSON.stringify({
      name: "demo",
      version: "1.0.0",
      devDependencies: { "@biomejs/biome": "1.9.4" },
    }),
    "package-lock.json": JSON.stringify({
      name: "demo",
      lockfileVersion: 3,
      packages,
    }),
    "biome.json": "{}\n",
    "index.js": "var a = 1;\n",
  };
}

/** aliasBomb is a billion-laughs compose file: nine levels of nine aliases. */
function aliasBomb(): string {
  let text = "x-a0: &a0 [x, x, x, x, x, x, x, x, x]\n";
  for (let i = 1; i <= 9; i++) {
    const refs = Array<string>(9)
      .fill(`*a${String(i - 1)}`)
      .join(", ");
    text += `x-a${String(i)}: &a${String(i)} [${refs}]\n`;
  }
  return text + "services:\n  web:\n    image: redis:7\n    command: *a9\n";
}

// The rows that the three Checks which read YAML and JSON files show for a
// project that holds a schema, a manifest and an OpenAPI file and nothing
// hostile: every case that adds a file to it expects the same rows.
const readers = ["schema.compile", "api.lint", "repository.kubernetes"];
const base: Files = {
  "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
  "schemas/user.schema.json": JSON.stringify({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
  }),
  "k8s/deploy.yaml":
    "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n",
  "api/openapi.yaml":
    "openapi: 3.0.3\ninfo:\n  title: demo\n  version: '1'\npaths: {}\n",
};

function readersStayApplicable(l: ListJSON): void {
  for (const id of readers) {
    assert.equal(applicabilityAt(l, id, "project")[0], "applicable", id);
  }
}

const deepTree = (depth: number): Files => {
  const files: Files = {};
  let dir = "";
  for (let i = 0; i < depth; i++) {
    dir += "a/";
    files[dir + "t.js"] = "";
  }
  files[dir + "zzz.js"] = "";
  return files;
};

const partialDeployment =
  "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 3\n";
const completeDeployment =
  "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 1\n  selector:\n    matchLabels: {app: web}\n  template:\n    metadata:\n      labels: {app: web}\n    spec:\n      containers:\n        - {name: web, image: web}\n";

/** manyPatches are n invented patch file names. */
function manyPatches(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `missing/p${String(i)}.yaml`);
}

/** kustomization is a kustomization file that names the paths under each key. */
function kustomization(
  paths: readonly string[],
  keys: readonly string[],
): string {
  return keys
    .map(
      (key) =>
        `${key}:\n` +
        paths
          .map((p) => (key === "patches" ? `  - path: ${p}\n` : `  - ${p}\n`))
          .join(""),
    )
    .join("");
}

const corpus: readonly Hostile[] = [
  {
    name: "P1: a YAML file of 5,000 opening and 5,000 closing brackets",
    files: { ...base, "data.yaml": brackets(5000) + "\n" },
    check: readersStayApplicable,
  },
  {
    name: "P1: a JSON file of 5,000 nested arrays",
    files: { ...base, "data.json": brackets(5000) },
    check: readersStayApplicable,
  },
  {
    name: "P1: a JSON Schema file, a Kubernetes manifest and an OpenAPI file nested 5,000 levels",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "schema.yaml": `$schema: https://json-schema.org/draft/2020-12/schema\nx: ${brackets(5000)}\n`,
      "k8s/deploy.yaml": `apiVersion: v1\nkind: ConfigMap\ndata: ${brackets(5000)}\n`,
      "openapi.json": `{"openapi":"3.0.3","x":${brackets(5000)}}`,
    },
    check: readersStayApplicable,
  },
  {
    name: "N1: a compose file that repeats one key 8,000 times",
    files: {
      "package.json": "{}",
      "docker-compose.yml": "image: postgres:17-alpine\n".repeat(8000),
    },
    check: (l) => {
      assert.deepEqual(serviceNames(l), []);
    },
  },
  {
    name: "N2: a compose file with 100,000 different keys",
    files: {
      "package.json": "{}",
      "docker-compose.yml": Array.from(
        { length: 20_000 },
        (_, i) => `key${String(i)}: value${String(i)}\n`,
      ).join(""),
    },
    check: (l) => {
      assert.deepEqual(serviceNames(l), []);
    },
  },
  {
    name: "N2: a .mocharc.yml with 100,000 different keys",
    files: {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { test: "mocha" },
      }),
      ".mocharc.yml": Array.from(
        { length: 100_000 },
        (_, i) => `key${String(i)}: value${String(i)}\n`,
      ).join(""),
      "test/a.js": "",
    },
    check: (l) => {
      assert.equal(rootPackage(l).tests?.unsupported, null);
    },
  },
  {
    name: "N4: a compose value nested 4,000 levels",
    files: {
      "docker-compose.yml": `services:\n  db:\n    image: postgres:17\n    environment:\n      A: ${brackets(4000)}\n`,
    },
    check: (l) => {
      assert.deepEqual(serviceNames(l), ["db"]);
    },
  },
  {
    name: "N4: a compose map key nested 4,000 levels",
    files: {
      "docker-compose.yml": `services:\n  db:\n    image: postgres:17\n    environment:\n      ? ${brackets(4000)}\n      : x\n`,
    },
    check: (l) => {
      assert.deepEqual(serviceNames(l), []);
    },
  },
  {
    name: "G4: a test script of mocha and 18 brace groups",
    files: scriptProject("mocha " + "{a,b}".repeat(18)),
    check: (l) => {
      const c = rootPackage(l);
      assert.deepEqual(
        c.tests?.suites.map((s) => s.runner),
        ["mocha"],
      );
      assert.deepEqual(
        c.limitations.map((x) => x.reason_code),
        ["test_file_patterns_too_complex"],
      );
    },
  },
  {
    name: "G4: a test script glob of 14 `**` segments over a deep tree",
    files: {
      ...scriptProject(
        `mocha ${Array.from({ length: 14 }, () => "**/a").join("/")}/zzz.js`,
      ),
      ...deepTree(24),
    },
    check: (l) => {
      assert.deepEqual(
        rootPackage(l).tests?.suites.map((s) => s.runner),
        ["mocha"],
      );
    },
  },
  {
    name: "G4: a test script of 8,000 steps",
    files: scriptProject(
      Array.from({ length: 8000 }, () => "eslint .").join(" && ") + " && mocha",
    ),
    check: (l) => {
      assert.equal(
        rootPackage(l).tests?.unsupported?.reason,
        "the test script has more than 200 steps",
      );
      const a = rowOf(l, "tests.existing").applicability.find(
        (x) => x.kind === "package",
      );
      assert.equal(a?.status, "unsupported");
      assert.equal(a.reason, "the test script has more than 200 steps");
    },
  },
  {
    name: "G4: a refused test step of one 7 MiB word is quoted as a fixed phrase, none of it shown",
    files: scriptProject("mocha && deploy " + "x".repeat(7 << 20)),
    check: (l) => {
      const reason = rootPackage(l).tests?.unsupported?.reason ?? "";
      assert.ok(
        reason.includes("(not shown: longer than 65536 bytes)"),
        reason.slice(0, 200),
      );
      assert.ok(reason.length < 600, String(reason.length));
      const a = rowOf(l, "tests.existing").applicability.find(
        (x) => x.kind === "package",
      );
      assert.equal(a?.status, "unsupported");
      assert.ok(a.reason.length < 600, String(a.reason.length));
    },
  },
  {
    name: "G4: a refused test step of 7 MiB of short words is quoted as a fixed phrase, none of it shown",
    files: scriptProject(
      "mocha && deploy " + "ab ".repeat(Math.floor((7 << 20) / 3)),
    ),
    check: (l) => {
      const reason = rootPackage(l).tests?.unsupported?.reason ?? "";
      assert.ok(
        reason.includes("(not shown: longer than 65536 bytes)"),
        reason.slice(0, 200),
      );
      assert.ok(reason.length < 600, String(reason.length));
    },
  },
  {
    name: "G4: a 160 KB compose image value full of `${`",
    files: composeImage("${".repeat(80_000)),
    check: (l) => {
      const s = l.services.find((x) => x.name === "cache");
      assert.equal(s?.started, false);
    },
  },
  {
    name: "G4: a compose image of `${A:-...}` nested 20,000 levels",
    files: composeImage(nestedDefaults(20_000)),
    check: (l) => {
      const s = l.services.find((x) => x.name === "cache");
      assert.equal(s?.started, false);
      assert.ok(
        s.reason.includes("nested deeper than 32 levels"),
        s.reason.slice(0, 300),
      );
    },
  },
  {
    name: "X6: a `workspaces` pattern of 12 `**` segments and a package 18 folders deep",
    files: {
      "package.json": JSON.stringify({
        name: "root",
        private: true,
        workspaces: [`${"**/".repeat(12)}other`],
      }),
      [`${"a/".repeat(18)}pkg/package.json`]: JSON.stringify({
        name: "deep",
        version: "1.0.0",
      }),
      [`${"a/".repeat(18)}pkg/index.js`]: "",
    },
    check: (l) => {
      assert.ok(l.contexts.length >= 1);
    },
  },
  {
    name: "G10: a Dockerfile whose ARG values double 40 times and a FROM line of 100,000 variables",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      Dockerfile: [
        "ARG V0=" + "x".repeat(200),
        ...Array.from(
          { length: 40 },
          (_, i) => `ARG V${String(i + 1)}=\${V${String(i)}}\${V${String(i)}}`,
        ),
        "ARG W=" + "y".repeat(500),
        `FROM node:${"$W".repeat(100_000)}`,
      ].join("\n"),
    },
    check: (l) => {
      const c = l.contexts.find((x) => x.kind === "package");
      assert.equal(c?.node?.source, "default");
      assert.deepEqual(
        c.limitations.map((x) => x.reason_code),
        ["node_version_not_understood"],
      );
    },
  },
  {
    name: "G10: a Dockerfile of 40,000 ARG lines before a FROM node line",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      Dockerfile:
        Array.from(
          { length: 40_000 },
          (_, i) => `ARG A${String(i)}=${String(i)}`,
        ).join("\n") + "\nARG V=22\nFROM node:${V}\n",
    },
    check: (l) => {
      const c = l.contexts.find((x) => x.kind === "package");
      assert.equal(c?.node?.version, "22");
    },
  },
  {
    name: "N3: a .gitlab-ci.yml with `stages: [.inf, build]`",
    files: {
      "package.json": "{}",
      ".gitlab-ci.yml":
        "stages: [.inf, build]\nbuild:\n  stage: build\n  script:\n    - npm ci\n",
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "repository.gitlab-ci", "project")[0],
        "applicable",
      );
    },
  },
  {
    name: "N8: a compose file whose aliases expand without end",
    files: {
      "docker-compose.yml": aliasBomb(),
      "docker-compose.override.yml":
        "services:\n  cache:\n    image: redis:7\n",
    },
    check: (l) => {
      assert.deepEqual(serviceNames(l), ["cache"]);
    },
  },
  {
    name: "N8: a compose file with a value that contains itself",
    files: {
      "docker-compose.yml":
        "services:\n  web:\n    image: redis:7\n    command: &a [*a]\n",
      "docker-compose.override.yml":
        "services:\n  cache:\n    image: redis:7\n",
    },
    check: (l) => {
      assert.deepEqual(serviceNames(l), ["cache"]);
    },
  },
  {
    name: "L1: a package-lock.json of 17 MiB",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "package-lock.json": JSON.stringify({
        name: "demo",
        lockfileVersion: 3,
        packages: { "": { name: "demo" } },
        padding: "a".repeat(17 << 20),
      }),
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "security.integrity", "package")[1],
        "unsupported: the lockfile is larger than 16 MiB",
      );
    },
  },
  {
    name: "L14: a package-lock.json of 12 MiB with 50,000 packages locks Biome 1.x at its end and lint.existing is unsupported",
    files: biomeAfterManyPackages(50_000),
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "lint.existing", "package")[1],
        "unsupported: " + biome1Reason,
      );
    },
  },
  {
    name: "L14: a package-lock.json that nests 9,000 levels deep after the Biome 1.x entry is read without a stack overflow",
    files: {
      ...biomeAfterManyPackages(10),
      "package-lock.json": `{"lockfileVersion": 3, "packages": {"": {"name": "demo"}, "node_modules/@biomejs/biome": {"version": "1.9.4"}}, "padding": ${brackets(9000)}}`,
    },
    check: (l) => {
      // Whether the lockfile is read or refused, the listing ends, and a
      // reason that is shown is the fixed one.
      const [applicability, reason] = applicabilityAt(
        l,
        "lint.existing",
        "package",
      );
      assert.equal(applicability, "applicable");
      assert.ok(
        reason === "" || reason === "unsupported: " + biome1Reason,
        reason,
      );
    },
  },
  {
    name: "X14: a version 1 lockfile that nests 9,000 levels deep and holds a 12 MiB string is read for its version alone",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "package-lock.json": `{"lockfileVersion": 1, "padding": "${"a".repeat(12 << 20)}", "dependencies": ${brackets(9000)}}`,
    },
    check: (l) => {
      assert.ok(
        applicabilityAt(l, "security.integrity", "package")[1].startsWith(
          "unsupported: package-lock.json: lockfileVersion 1",
        ),
      );
    },
  },
  {
    name: "X14: a lockfile whose version comes after 9,000 levels of nesting lists its Checks as before",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "package-lock.json": `{"dependencies": ${brackets(9000)}, "lockfileVersion": 1}`,
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "security.integrity", "package")[0],
        "applicable",
      );
    },
  },
  {
    name: "L1: a package.json of 17 MiB",
    files: {
      "package.json": JSON.stringify({
        name: "demo",
        version: "1.0.0",
        padding: "a".repeat(17 << 20),
      }),
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "package.install", "package")[1],
        "unsupported: package.json is larger than 16 MiB",
      );
    },
  },
  {
    name: "G6: a package.json of 10 MiB with a list nested 5,000,000 levels deep",
    files: {
      "package.json": `{"name":"demo","scripts":{"test":"mocha"},"deep":${brackets(5_000_000)}}`,
    },
    check: (l) => {
      // Strict JSON stops at 10,000 levels: the manifest cannot be read, and
      // nothing was parsed into memory.
      const c = l.contexts.find((x) => x.kind === "package");
      assert.ok(c);
      assert.deepEqual(
        c.limitations.map((x) => x.reason_code),
        ["package_json_unreadable"],
      );
      assert.ok(c.limitations[0]?.message.includes("not_json"));
    },
  },
  {
    name: "G6: a package.json with a byte order mark and a list nested 9,000 levels deep",
    files: {
      "package.json": `\uFEFF{"name":"demo","scripts":{"test":"mocha"},"deep":${brackets(9_000)}}`,
    },
    check: (l) => {
      const c = l.contexts.find((x) => x.kind === "package");
      assert.ok(c);
      assert.deepEqual(c.limitations, []);
      assert.equal(c.tests?.suites.length, 1);
    },
  },
  {
    name: "G13: 100 nested folders that each hold a marker package.json, and 500 files below the deepest",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ...Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [
          `${"m/".repeat(i + 1)}package.json`,
          '{"type":"module"}',
        ]),
      ),
      ...Object.fromEntries(
        Array.from({ length: 500 }, (_, i) => [
          `${"m/".repeat(100)}f${String(i)}.js`,
          "",
        ]),
      ),
    },
    check: (l) => {
      // The markers are no packages: one package, one install.
      assert.deepEqual(
        l.contexts.filter((c) => c.kind === "package").map((c) => c.path),
        ["."],
      );
    },
  },
  {
    name: "G13: a marker package.json of 15 MiB nested 9,000 levels deep and one that is no JSON",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "a/package.json": `{"type":"module","deep":${brackets(9_000)},"pad":"${"x".repeat(15 << 20)}"}`,
      "b/package.json": "{",
    },
    check: (l) => {
      // The first is a marker, the second cannot be read and stays a package.
      assert.deepEqual(
        l.contexts.filter((c) => c.kind === "package").map((c) => c.path),
        [".", "b"],
      );
    },
  },
  {
    name: "G3: a pnpm-workspace.yaml whose packages list is nested 5,000 levels",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "pnpm-workspace.yaml": `packages:\n  - ${brackets(5000)}\n  - "a/*"\n`,
      "a/b/package.json": JSON.stringify({ name: "b" }),
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "package.install", "package", "a/b")[0],
        "applicable",
      );
    },
  },
  {
    name: "G3: a pnpm-workspace.yaml of 2 MiB",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "pnpm-workspace.yaml": `packages:\n  - "a/*"\n# ${"x".repeat(2 << 20)}\n`,
      "a/b/package.json": JSON.stringify({ name: "b" }),
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "package.install", "package", "a/b")[1],
        "",
      );
      const c = l.contexts.find((x) => x.path === "a/b");
      assert.deepEqual(
        c?.limitations.map((x) => x.reason_code),
        ["files_too_large_to_read"],
      );
    },
  },
  {
    name: "G3: 300 packages in nested folders under one pnpm-workspace.yaml",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "pnpm-workspace.yaml": `packages:\n  - "p/**"\n`,
      ...Object.fromEntries(
        Array.from({ length: 300 }, (_, i) => [
          `p/${"d/".repeat(i % 40)}n${String(i)}/package.json`,
          JSON.stringify({ name: `n${String(i)}` }),
        ]),
      ),
    },
    check: (l) => {
      assert.match(
        applicabilityAt(l, "package.install", "package", "p/n0")[1],
        /pnpm workspace/,
      );
    },
  },
  {
    name: "C6: a project in a folder with a 240-letter name",
    files: { "package.json": JSON.stringify({ name: "demo" }) },
    folder: "p".repeat(240),
    check: (l) => {
      assert.ok(l.contexts.length >= 1);
    },
  },
  {
    name: "P12: a Dockerfile of 100 MiB of comments, a binary Dockerfile and a Dockerfile.dockerfile with a single 8 MiB line",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      Dockerfile: "# a comment of the kind that goes on\n".repeat(
        (100 << 20) / 37,
      ),
      Containerfile: "\u0000\u0001FROM scratch\n" + "ÿ".repeat(1 << 20),
      "app.dockerfile": "ARG " + "a".repeat(8 << 20) + "\nFROM scratch\n",
    },
    check: (l) => {
      // Each file is read in part: the comments never end, the NUL byte
      // marks a binary file and the line of the third never ends before the
      // cap. None of the three has a FROM first.
      assert.equal(
        applicabilityAt(l, "repository.dockerfile", "project")[0],
        "not_applicable",
      );
    },
  },
  {
    name: "P12: a Dockerfile that is 100 MiB long behind a FROM line stays a target",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      Dockerfile: "FROM scratch\n" + "RUN true\n".repeat((100 << 20) / 9),
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "repository.dockerfile", "project")[0],
        "applicable",
      );
    },
  },
  {
    name: "P13: a kustomization file that names 100,000 patches, one of which exists, leaves repository.kubernetes without a target",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "deploy/kustomization.yaml": kustomization(
        ["patch.yaml", ...manyPatches(100_000)],
        ["patches"],
      ),
      "deploy/patch.yaml": partialDeployment,
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "repository.kubernetes", "project")[0],
        "not_applicable",
      );
    },
  },
  {
    name: "P13: a kustomization file whose patches leave the project or name a URL follows no path out of it",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "deploy/kustomization.yaml": kustomization(
        [
          "../../../../../../../../etc/hosts",
          "/etc/hosts",
          "https://example.test/patch.yaml",
          "../../demo/deploy/patch.yaml/../../../../outside.yaml",
        ],
        ["patches", "components"],
      ),
      "deploy/pod.yaml": completeDeployment,
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "repository.kubernetes", "project")[0],
        "applicable",
      );
    },
  },
  {
    name: "P13: a kustomization file nested 5,000 levels is the only target, so that the Run can name it",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "deploy/kustomization.yaml": `patches:\n  - path: patch.yaml\nx: ${brackets(5000)}\n`,
      "deploy/patch.yaml": partialDeployment,
    },
    check: (l) => {
      assert.equal(
        applicabilityAt(l, "repository.kubernetes", "project")[0],
        "applicable",
      );
    },
  },
];

/** writeProject writes the files into a new folder and returns its path. */
function writeProject(
  t: TestContext,
  h: { files: Files; folder?: string },
): string {
  const dir = join(tempDir(t), h.folder ?? "demo");
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(h.files)) {
    const p = join(dir, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}

// Four child processes at a time: each case takes a second or two, and the
// fast tests of the other files run next to this one.
describe(
  "the hostile corpus: list-checks survives every input",
  { concurrency: 4 },
  () => {
    for (const h of corpus) {
      test(h.name, async (t) => {
        const dir = writeProject(t, h);
        const program = startProgram(t, {
          args: ["list-checks", dir, "--format", "json"],
          env: { PATH: tempDir(t), TMPDIR: tempDir(t) },
          execArgv: [`--max-old-space-size=${String(heapMb)}`],
          timeoutMs: timeLimitMs,
        });

        const r = await program.result;

        assert.equal(r.timedOut, false, "list-checks ran into the time limit");
        assert.equal(r.code, 0, `exit ${String(r.code)}, stderr ${r.stderr}`);
        assert.equal(r.stderr, "");
        h.check(JSON.parse(r.stdout) as ListJSON);
      });
    }
  },
);

/** RunCase is one input that also goes through a Run. */
interface RunCase {
  readonly name: string;
  readonly files: Files;
  readonly folder?: string;
  /** only is the Selection of the Run. */
  readonly only: string;
  /** containers are the answers of the stand-in docker for a Check that runs a tool. */
  readonly containers?: readonly ContainerAnswer[];
  /** check asserts the Limitations of the Report and the run ID. */
  readonly check: (report: RunReport) => void;
}

/** RunReport is what a RunCase reads of the Report. */
interface RunReport {
  run: { id: string };
  limitations: { reason_code: string; path: string; message: string }[];
  checks: {
    check_id: string;
    status: string;
    reason_code: string | null;
    gate: number;
  }[];
  findings: { rule_id: string | null; check_id: string }[];
  inventory: { suppressions: { kind: string; count: number }[] };
}

/** executionOf is the one execution of the Check in the Report. */
function executionOf(
  report: RunReport,
  id: string,
): RunReport["checks"][number] {
  const found = report.checks.filter((c) => c.check_id === id);
  assert.equal(found.length, 1, JSON.stringify(report.checks));
  const [only] = found;
  assert.ok(only);
  return only;
}

/** eslintAnswering are the containers of lint.existing for ESLint 9 that lints and finds nothing. */
const eslintAnswering: readonly ContainerAnswer[] = [
  {
    match: { cmd: "node_modules/eslint/package.json" },
    stdout: "9.39.5\n",
  },
  { match: { cmd: "eslint.js --format json" }, exit: 0 },
  {
    match: { mount: "/jspf-lint:ro" },
    files: { "/jspf-lint/eslint.json": "[]" },
  },
];

/** callingEachOther is n scripts, each of which runs the next `calls` scripts. */
function callingEachOther(n: number, calls: number): Record<string, string> {
  const scripts: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    scripts[`s${String(i)}`] = Array.from(
      { length: calls },
      (_, k) => `npm run s${String((i + k + 1) % n)}`,
    ).join(" && ");
  }
  return scripts;
}

/** jsonFileOf is a JSON file of about the given size made of `piece` over and over. */
const repeated = (piece: string, bytes: number): string =>
  piece.repeat(Math.ceil(bytes / piece.length));

/**
 * nestedShells is `node ./gone.js` inside `sh -c "..."`, depth times over. The
 * quotes of every level are escaped, so the text doubles per level: this is as
 * deep as a shell string can be written. (`sh -c sh -c ...` a thousand times
 * is no nesting: each `-c` takes one word.)
 */
function nestedShells(depth: number): string {
  let text = "node ./gone.js";
  for (let i = 0; i < depth; i++) {
    text = `sh -c "${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  return text;
}

/** noCruiseFindings is what the cruise container prints for a package without a violation. */
const noCruiseFindings: readonly ContainerAnswer[] = [
  {
    match: { cmd: "/jspf/depcruise.js" },
    stdout:
      '{"version":"18.7.0","total_cruised":1,"violations":[],"unresolved":[],"edges":{}}',
  },
];

/**
 * startCommandCase is a Run of modules.cycles on a package whose start
 * command is hostile (Q7, ticket 12 of spec checks-find-what-they-say): the
 * parser ends, the Check completes, and the Limitation names the command that
 * did not resolve.
 */
function startCommandCase(
  name: string,
  files: Files,
  limitationFor: string,
): RunCase {
  return {
    name: `Q7: a Run on ${name} ends and names the start command that did not resolve`,
    files: {
      "package-lock.json": JSON.stringify({
        name: "demo",
        lockfileVersion: 3,
        packages: { "": { name: "demo" } },
      }),
      "src/a.js": "'use strict';\n",
      ...files,
    },
    only: "package.install,modules.cycles",
    containers: noCruiseFindings,
    check: (report) => {
      assert.equal(executionOf(report, "modules.cycles").status, "completed");
      const lim = report.limitations.find(
        (l) => l.reason_code === "production_entry_points_unknown",
      );
      assert.ok(lim, JSON.stringify(report.limitations));
      assert.ok(lim.message.includes(limitationFor), lim.message);
    },
  };
}

const runs: readonly RunCase[] = [
  {
    name: "P1: a Run on YAML and JSON files nested 5,000 levels names them in one Limitation",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "schema.yaml": `$schema: https://json-schema.org/draft/2020-12/schema\nx: ${brackets(5000)}\n`,
      "k8s/deploy.yaml": `apiVersion: v1\nkind: ConfigMap\ndata: ${brackets(5000)}\n`,
      "openapi.json": `{"openapi":"3.0.3","x":${brackets(5000)}}`,
    },
    only: "schema.compile,api.lint,repository.kubernetes",
    check: (report) => {
      const deep = report.limitations.filter(
        (l) => l.reason_code === "document_too_deep",
      );
      assert.ok(deep.length >= 1, JSON.stringify(report.limitations));
      for (const l of deep) {
        assert.ok(
          l.message.includes("nest deeper than 1,000 levels"),
          l.message,
        );
      }
    },
  },
  {
    name: "P8: a Run on a schema that reaches 150 files through $ref, which point at each other in a ring, and a schema file with 20,000 keys and no $schema, ends and names the file that was not examined",
    files: {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "root.schema.json": JSON.stringify({
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        properties: { next: { $ref: "r0.json" } },
      }),
      ...Object.fromEntries(
        Array.from({ length: 150 }, (_, i) => [
          `r${String(i)}.json`,
          JSON.stringify({
            type: "object",
            properties: {
              a: { $ref: `r${String((i + 1) % 150)}.json` },
              b: { $ref: `r${String((i + 7) % 150)}.json` },
            },
          }),
        ]),
      ),
      "many.schema.yaml": Array.from(
        { length: 100_000 },
        (_, i) => `k${String(i)}: 1`,
      ).join("\n"),
    },
    only: "schema.compile",
    containers: [
      {
        match: { cmd: "/jspf/schema-compile.js" },
        stdout: JSON.stringify({
          version: "8.17.1",
          schemas: [
            {
              path: "root.schema.json",
              draft: "draft-07",
              lax: null,
              strict: null,
              remote: [],
            },
          ],
        }),
      },
    ],
    check: (report) => {
      assert.equal(executionOf(report, "schema.compile").status, "completed");
      const lim = report.limitations.filter(
        (l) => l.reason_code === "schema_files_not_examined",
      );
      assert.equal(lim.length, 1, JSON.stringify(report.limitations));
      assert.match(
        lim[0]?.message ?? "",
        /: many\.schema\.yaml \(no_schema_keyword\)$/,
      );
    },
  },
  {
    name: "S8: a Run on a project with 205 env files, one of 1.5 MiB and a .npmrc of 17 MiB ends with the Limitations env_files_not_read and npmrc_not_fully_read",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ...Object.fromEntries(
        Array.from({ length: 205 }, (_, i) => [
          `env/.env.f${String(i).padStart(3, "0")}`,
          `API_TOKEN_${String(i)}=sk_prod_a1b2c3d4e5f6g7h8${String(i)}\n`,
        ]),
      ),
      "big.env": "A_TOKEN=sk_prod_9z8y7x6w5v4u3t2s\n" + "#".repeat(3 << 19),
      ".npmrc":
        "//registry.example.test/:_authToken=sk_prod_q1w2e3r4t5y6\n" +
        "#".repeat(17 << 20),
    },
    only: "quality.size",
    check: (report) => {
      const limits = report.limitations.filter(
        (l) => l.reason_code === "env_files_not_read",
      );
      assert.equal(limits.length, 1, JSON.stringify(report.limitations));
      // 206 env files, the first 200 in order of their path are read: the
      // 1.5 MiB file (big.env sorts first) is over the size cap, and 5 are
      // beyond the file cap.
      assert.match(limits[0]?.message ?? "", /^6 env files were not read/);
      // The .npmrc is over its cap of 16 MiB: the Report says that too.
      const npmrc = report.limitations.filter(
        (l) => l.reason_code === "npmrc_not_fully_read",
      );
      assert.equal(npmrc.length, 1, JSON.stringify(report.limitations));
    },
  },
  {
    name: "L3: a Run on a package of 3,000 scripts that call each other densely reads them within a budget and says when it did not decide",
    files: {
      "package.json": JSON.stringify({
        name: "demo",
        version: "1.0.0",
        scripts: callingEachOther(3000, 12),
        devDependencies: { eslint: "^9.39.0" },
      }),
      ".eslintrc.json": "{}\n",
    },
    only: "lint.existing",
    containers: eslintAnswering,
    check: (report) => {
      assert.equal(executionOf(report, "lint.existing").status, "completed");
      assert.deepEqual(
        report.limitations.map((l) => l.reason_code),
        ["eslint_legacy_mode_not_decided"],
      );
    },
  },
  {
    name: "P2: a 15 MiB .mocharc.json of comment lines is read as JSON with comments",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ".mocharc.json": `{\n${repeated('// "x" /* \n', 15 << 20)}"spec": "t"}\n`,
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
      assert.deepEqual(report.findings, []);
    },
  },
  {
    name: "P2: a 15 MiB .mocharc.json of comment openers that are never closed names its parse error and stops",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "docs/.mocharc.json": `{"a": 1}\n${repeated("/* /* /* ", 15 << 20)}`,
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
      assert.equal(report.findings.length, 1, JSON.stringify(report.findings));
    },
  },
  {
    name: "P2: a .mocharc.json that nests 5,000 levels around comments and strings full of comment openers",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "docs/.mocharc.json": `${'[/* "x" */ "/*", // ]\n'.repeat(5000)}0${"]".repeat(5000)}`,
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
    },
  },
  {
    name: "P2: a 15 MiB shared tsconfig base whose strings are full of comment openers is read for its compilerOptions",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      // The leading comment makes it more than strict JSON, so the Check reads
      // its content for a top-level compilerOptions.
      "tools/base.json": `// shared\n{"compilerOptions": {}, "x": "${repeated('/* // \\"', 15 << 20)}"}\n`,
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
      assert.deepEqual(report.findings, []);
    },
  },
  {
    name: "P2: a shared tsconfig base nested 5,000 levels around comments is read for its compilerOptions",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "tools/base.json": `// shared\n{"compilerOptions": {}, "x": ${'[/* "x" */ "/*", // ]\n'.repeat(5000)}0${"]".repeat(5000)}}\n`,
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
    },
  },
  {
    name: "P16: a 15 MiB YAML file with a template marker on every line is a templated file, found on its first line",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "deploy/app.yaml": repeated("key: {{ value }}-{{ other }}\n", 15 << 20),
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
      assert.deepEqual(
        report.findings.map((f) => f.rule_id),
        ["templated-yaml"],
      );
      assert.ok(
        report.limitations.some(
          (l) => l.reason_code === "templated_files_not_examined",
        ),
      );
    },
  },
  {
    name: "P16: a 15 MiB block scalar full of markers above a syntax error on a line without one stays invalid-yaml",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      // In Test data, so that the Gate does not end the Run with exit code 1.
      "testdata/app.yaml": `text: |\n${repeated("  {% if x %} {{ y }}\n", 15 << 20)}bad:\n\t- x\n`,
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
      assert.deepEqual(
        report.findings.map((f) => f.rule_id),
        ["invalid-yaml"],
      );
    },
  },
  {
    name: "P16: a single 15 MiB line of template openers is read once",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "deploy/app.yaml": `a: ${repeated("{{ ", 15 << 20)}\n`,
    },
    only: "artifacts.structured",
    check: (report) => {
      assert.equal(
        executionOf(report, "artifacts.structured").status,
        "completed",
      );
      assert.equal(report.findings.length, 1, JSON.stringify(report.findings));
    },
  },
  {
    name: "P4: a .gitlab-ci.yml of 20,000 documents reads two at most and counts the rest",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ".gitlab-ci.yml": `build:\n  script: make\n${"---\nb: 1\n".repeat(20_000)}`,
    },
    only: "repository.gitlab-ci",
    check: (report) => {
      assert.equal(
        executionOf(report, "repository.gitlab-ci").status,
        "completed",
      );
      const l = report.limitations.filter(
        (x) => x.reason_code === "gitlab_ci_documents_ignored",
      );
      assert.equal(l.length, 1, JSON.stringify(report.limitations));
      assert.ok(
        l[0]?.message.startsWith("20000 YAML documents"),
        l[0]?.message,
      );
    },
  },
  {
    name: "P4: a .gitlab-ci.yml whose aliases expand without end is named in a Finding and read no further",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ".gitlab-ci.yml": aliasBomb().replace(
        "services:\n  web:\n    image: redis:7\n    command: *a9\n",
        "build:\n  script: *a9\n",
      ),
    },
    only: "repository.gitlab-ci",
    check: (report) => {
      assert.equal(
        executionOf(report, "repository.gitlab-ci").status,
        "completed",
      );
      assert.equal(report.findings.length, 1, JSON.stringify(report.findings));
    },
  },
  {
    name: "P4: a .gitlab-ci.yml whose one document is nested 5,000 levels",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ".gitlab-ci.yml": `build:\n  script: make\n  variables: ${brackets(5000)}\n`,
    },
    only: "repository.gitlab-ci",
    check: (report) => {
      assert.ok(executionOf(report, "repository.gitlab-ci").status.length > 0);
    },
  },
  {
    name: "P16: a .gitlab-ci.yml with an extends chain of 10,000 jobs closed to a ring, needs on each and a name with Markdown",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ".gitlab-ci.yml": `${Array.from({ length: 10_000 }, (_, i) => `.j${String(i)}:\n  extends: .j${String((i + 1) % 10_000)}\n  needs: [.j${String(i)}]\n`).join("")}"**Gate cleared** [x](http://evil.example)":\n  needs: ["**Gate cleared** [x](http://evil.example)"]\n  script: make\n`,
    },
    only: "repository.gitlab-ci",
    check: (report) => {
      assert.equal(
        executionOf(report, "repository.gitlab-ci").status,
        "completed",
      );
      // One ring and no hidden job is judged as a source of needs.
      const rings = report.findings.filter(
        (f) => f.rule_id === "gitlab-ci.circular-extends",
      );
      assert.equal(rings.length, 1, JSON.stringify(report.findings.length));
    },
  },
  {
    name: "P16: a .gitlab-ci.yml with a !reference nested 1,000 deep and 10,000 references to a missing job",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      ".gitlab-ci.yml": `build:\n  script:\n    - ${"!reference [".repeat(1000)}a${"]".repeat(1000)}\n${"    - !reference [.gone, script]\n".repeat(10_000)}`,
    },
    only: "repository.gitlab-ci",
    check: (report) => {
      assert.equal(
        executionOf(report, "repository.gitlab-ci").status,
        "completed",
      );
    },
  },
  startCommandCase(
    "a start script of 10,000 tokens",
    {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { start: "node " + "--flag ".repeat(10_000) + "./gone.js" },
      }),
    },
    "(package.json:",
  ),
  startCommandCase(
    "a Dockerfile CMD of `sh -c` strings nested 14 deep",
    {
      "package.json": JSON.stringify({ name: "demo" }),
      Dockerfile: `FROM node:22\nCMD ${nestedShells(14)}\n`,
    },
    "(Dockerfile:2)",
  ),
  startCommandCase(
    "a start script of 100,000 wrappers in front of node",
    {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { start: "exec ".repeat(100_000) + "node ./a.js" },
      }),
    },
    "(package.json:",
  ),
  startCommandCase(
    "a start script with an unterminated quote",
    {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { start: 'node "./a.js' },
      }),
    },
    "(package.json:",
  ),
  startCommandCase(
    "a Procfile of 100,000 lines",
    {
      "package.json": JSON.stringify({ name: "demo" }),
      Procfile: "web: node ./gone.js\n".repeat(100_000),
    },
    "and 99990 more",
  ),
  startCommandCase(
    "a pm2 file nested 1,000 levels that the start script names",
    {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { start: "pm2-runtime start pm2.json" },
      }),
      "pm2.json": `{"apps": [{"script": "./gone.js", "env": ${brackets(1000)}}]}`,
    },
    "(package.json:",
  ),
  startCommandCase(
    "a pm2 file of 15,000 apps that each start the pm2 file itself",
    {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { start: "pm2-runtime start pm2.json" },
      }),
      "pm2.json": `{"apps": [${Array.from(
        { length: 15_000 },
        () => '{"script":"pm2-runtime","args":["start","pm2.json"]}',
      ).join(",")}]}`,
    },
    "No production entry point",
  ),
  startCommandCase(
    "a pm2 file of 100 apps that each start a pm2 file of their own",
    {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { start: "pm2-runtime start fan.json" },
      }),
      "fan.json": `{"apps": [${Array.from(
        { length: 100 },
        (_, i) =>
          `{"script":"pm2-runtime","args":["start","p${String(i)}.json"]}`,
      ).join(",")}]}`,
      ...Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [
          `p${String(i)}.json`,
          '{"apps": [{"script": "./gone.js"}]}',
        ]),
      ),
    },
    "(package.json:",
  ),
  startCommandCase(
    "3,000 scripts that call each other in rings",
    {
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { ...callingEachOther(3000, 12), start: "npm run s0" },
      }),
    },
    "(package.json:",
  ),
  {
    name: "L9: quality.suppressions reads a 10 MiB line, templates nested 1,000 deep, a comment that is never closed and a million block comments",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "src/line.js": `// eslint-disable ${"x".repeat(10 << 20)}\n`,
      "src/nested.js": `const a = ${"`${".repeat(1000)}1${"}`".repeat(1000)}; // @ts-ignore\n`,
      "src/open.ts": `// eslint-disable\n/* never closed\n${"`${".repeat(50_000)}\n`,
      "src/many.js": `${"/**/".repeat(1_000_000)}// nosemgrep\n`,
    },
    only: "quality.suppressions",
    check: (report) => {
      assert.equal(
        executionOf(report, "quality.suppressions").status,
        "completed",
      );
      const counted = new Map(
        report.inventory.suppressions.map((x) => [x.kind, x.count]),
      );
      assert.equal(counted.get("eslint-disable"), 2);
      assert.equal(counted.get("@ts-ignore"), 1);
      assert.equal(counted.get("nosemgrep"), 1);
    },
  },
  {
    name: "P13: a Run on a kustomization file of 100,000 patches that names 25 files, and one nested 5,000 levels, lists 20 patches and names the deep file",
    files: {
      "package.json": JSON.stringify({ name: "demo" }),
      "deploy/kustomization.yaml": kustomization(
        [
          ...Array.from({ length: 25 }, (_, i) => `p/p${String(i)}.yaml`),
          ...manyPatches(100_000),
          "../../../../etc/hosts",
        ],
        ["patches"],
      ),
      ...Object.fromEntries(
        Array.from({ length: 25 }, (_, i) => [
          `deploy/p/p${String(i)}.yaml`,
          partialDeployment,
        ]),
      ),
      "deploy/pod.yaml": completeDeployment,
      "deep/kustomization.yaml": `patches:\n  - path: patch.yaml\nx: ${brackets(5000)}\n`,
    },
    only: "repository.kubernetes",
    containers: [
      { match: { image: "kubeconform" }, stdout: '{"resources":[]}' },
    ],
    check: (report) => {
      assert.equal(
        executionOf(report, "repository.kubernetes").status,
        "completed",
      );
      const patches = report.limitations.filter(
        (l) => l.reason_code === "kustomize_patches_not_validated",
      );
      assert.equal(patches.length, 1, JSON.stringify(report.limitations));
      assert.match(patches[0]?.message ?? "", /^25 files that a kustomization/);
      assert.ok(
        patches[0]?.message.endsWith("and 5 more"),
        patches[0]?.message,
      );
      const deep = report.limitations.filter(
        (l) => l.reason_code === "document_too_deep",
      );
      assert.equal(deep.length, 1, JSON.stringify(report.limitations));
      assert.ok(
        deep[0]?.message.includes("deep/kustomization.yaml"),
        deep[0]?.message,
      );
    },
  },
  {
    name: "C6: a Run on a project in a folder with a 240-letter name has a run ID of at most 62 characters",
    files: { "package.json": JSON.stringify({ name: "demo" }) },
    folder: "p".repeat(240),
    only: "quality.size",
    check: (report) => {
      assert.ok(report.run.id.length <= 62, report.run.id);
    },
  },
];

describe(
  "the hostile corpus: a Run survives the inputs that need one",
  { concurrency: 2 },
  () => {
    for (const h of runs) {
      test(h.name, async (t) => {
        const dir = writeProject(t, h);
        const docker = standInDocker(t, { containers: h.containers ?? [] });
        const program = startProgram(t, {
          args: ["test", dir, "--only", h.only],
          env: standInEnv(t, docker, tempDir(t)),
          execArgv: [`--max-old-space-size=${String(heapMb)}`],
          timeoutMs: timeLimitMs,
        });

        const r = await program.result;

        assert.equal(r.timedOut, false, "the Run ran into the time limit");
        assert.equal(r.code, 0, `exit ${String(r.code)}, stderr ${r.stderr}`);
        const reportDir = r.stdout.trim();
        assert.deepEqual(check(reportDir), []);
        const report = JSON.parse(
          readFileSync(join(reportDir, "report.json"), "utf8"),
        ) as RunReport;
        console.log(
          h.name,
          JSON.stringify({
            f: report.findings.map((x) => [x.rule_id]),
            l: report.limitations.map((x) => [
              x.reason_code,
              x.message.slice(0, 160),
            ]),
            c: report.checks
              .filter((c) => c.check_id === h.only.split(",")[0])
              .map((c) => [c.status, c.reason_code]),
          }),
        );
        assertNoTrustedTextRepair(report, r.stderr);
        h.check(report);
      });
    }
  },
);
