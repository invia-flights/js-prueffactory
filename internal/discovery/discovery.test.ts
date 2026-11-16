import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { NPM } from "../lockfile/detect.ts";
import { fileOf, project, tempFolder } from "./discovery.testutil.ts";
import {
  BuildOutput,
  discover,
  Documentation,
  type FileClass,
  folderNames,
  Source,
  TestCode,
  TestData,
} from "./discovery.ts";

test("folderNames lists the folders of a File class, sorted byte-wise", () => {
  assert.deepEqual(folderNames(TestData), [
    "__fixtures__",
    "__mocks__",
    "fixtures",
    "testdata",
  ]);
  assert.deepEqual(folderNames(BuildOutput), ["build", "coverage", "dist"]);
  assert.deepEqual(folderNames(TestCode), [
    "__tests__",
    "spec",
    "test",
    "tests",
  ]);
  assert.deepEqual(folderNames(Documentation), ["doc", "docs"]);
  assert.deepEqual(folderNames(Source), []);
});

test("files get their File class from folder names, the extension and the .min.js suffix", () => {
  const want: Record<string, FileClass> = {
    "src/app.js": Source,
    "index.js": Source,
    "test/a.test.js": TestCode,
    "tests/unit/b.js": TestCode,
    "src/__tests__/c.js": TestCode,
    "spec/d.js": TestCode,
    "test/fixtures/data.js": TestData, // Test data wins over Test code
    "src/__fixtures__/x.json": TestData,
    "testdata/y.js": TestData,
    "src/__mocks__/m.js": TestData,
    "dist/bundle.js": BuildOutput,
    "build/out.js": BuildOutput,
    "coverage/lcov-report/x.js": BuildOutput,
    "public/vendor.min.js": BuildOutput,
    "README.md": Documentation,
    "docs/api/openapi.yaml": Documentation,
    "docs/example.js": Source, // code below docs stays code
    "test/notes.md": Documentation, // prose is never loaded by a runner
    "fixtures/docs/broken.json": TestData, // Test data wins
    "dist/docs/guide.md": BuildOutput, // Build output wins
    "scripts/docker/Dockerfile": Source,
    "tester/not-a-test-folder.js": Source,
    "src/fixtures-like/not-data.js": Source,
  };
  const files: Record<string, string> = { "package.json": "{}" };
  for (const p of Object.keys(want)) files[p] = "";
  const proj = project(files);
  for (const [path, cls] of Object.entries(want)) {
    assert.equal(fileOf(proj, path).class, cls, path);
  }
});

test("packages and Context IDs: the project Context first, then packages in path order", () => {
  const proj = project({
    "package.json": '{"name":"root"}',
    "src/index.js": "",
    "ci/complexity/package.json": '{"name":"complexity"}',
    "ci/complexity/run.js": "",
    "node_modules/dep/package.json": "{}",
    "test/fixtures/pkg/package.json": "{}",
    "dist/package.json": "{}",
    "tools/standalone.js": "",
  });
  assert.deepEqual(
    proj.packages.map((p) => p.path),
    [".", "ci/complexity"],
    "not node_modules, Test data or Build output",
  );
  assert.deepEqual(
    proj.contexts.map((c) => `${c.id}:${c.kind}:${c.path}`),
    ["C-0001:project:.", "C-0002:package:.", "C-0003:package:ci/complexity"],
  );
  // A file belongs to its nearest package, files outside every package to
  // the project.
  assert.equal(fileOf(proj, "ci/complexity/run.js").contextID, "C-0003");
  assert.equal(fileOf(proj, "src/index.js").contextID, "C-0002");
});

test("files outside every package belong to the project Context", () => {
  const proj = project({
    "app/package.json": "{}",
    "app/a.js": "",
    "scripts/tool.js": "",
  });
  assert.equal(fileOf(proj, "scripts/tool.js").contextID, "C-0001");
});

test("a package Context records the pinned Node image and the container limits", () => {
  const proj = project({ "package.json": "{}" });
  const pkg = proj.contexts.find((c) => c.kind === "package");
  const n = pkg?.node;
  assert.ok(n, "package Context has no Node runtime");
  assert.equal(n.version, "24");
  assert.equal(n.source, "default");
  assert.equal(n.variant, "debian");
  assert.ok(n.image_digest.startsWith("sha256:"));
  assert.ok(n.image.includes("@sha256:"));
  assert.deepEqual(pkg.limits, { cpus: 2, memory_mb: 4096 });
});

test("a build step is detected from configs, emit settings and build scripts", () => {
  const needs: Record<string, Record<string, string>> = {
    "babel config": { "package.json": "{}", ".babelrc": "{}", "a.js": "" },
    "babel in manifest": {
      "package.json": '{"babel":{"presets":[]}}',
      "a.js": "",
    },
    "babel.config": { "package.json": "{}", "babel.config.js": "", "a.js": "" },
    webpack: { "package.json": "{}", "webpack.config.js": "", "a.js": "" },
    rollup: { "package.json": "{}", "rollup.config.mjs": "", "a.js": "" },
    vite: { "package.json": "{}", "vite.config.js": "", "a.js": "" },
    "tsconfig with ts and outDir": {
      "package.json": "{}",
      "tsconfig.json": '{"compilerOptions":{"outDir":"dist"}}',
      "src/a.ts": "",
    },
    "tsconfig with ts and rootDir": {
      "package.json": "{}",
      "tsconfig.json": '{"compilerOptions":{"rootDir":"src"}}',
      "src/a.ts": "",
    },
    "tsconfig with ts and declaration": {
      "package.json": "{}",
      "tsconfig.json": '{"compilerOptions":{"declaration":true}}',
      "src/a.mts": "",
    },
    "tsconfig with comments and trailing commas": {
      "package.json": "{}",
      "tsconfig.json":
        '{\n // emit\n "compilerOptions": {"outDir": "lib",},\n}\n',
      "a.cts": "",
    },
    "emit signal from a relative extends": {
      "package.json": "{}",
      "tsconfig.json": '{"extends":"./tsconfig.base.json"}',
      "tsconfig.base.json": '{"compilerOptions":{"outDir":"dist"}}',
      "a.ts": "",
    },
    "tsconfig with ts and a tsc build script": {
      "package.json": '{"scripts":{"build":"tsc -p ."}}',
      "tsconfig.json": "{}",
      "a.ts": "",
    },
    "tsconfig with ts and a bundler script": {
      "package.json":
        '{"scripts":{"prepare":"npm run clean && tsup src/index.ts"}}',
      "tsconfig.json": "{}",
      "a.ts": "",
    },
  };
  for (const [name, files] of Object.entries(needs)) {
    assert.notEqual(project(files).packages[0]?.buildStepReason, "", name);
  }
  const plain: Record<string, Record<string, string>> = {
    plain: { "package.json": "{}", "a.js": "" },
    "tsconfig only for editor": {
      "package.json": "{}",
      "tsconfig.json": "{}",
      "a.js": "",
    },
    "emit settings without TypeScript sources": {
      "package.json": "{}",
      "tsconfig.json": '{"compilerOptions":{"outDir":"dist"}}',
      "a.js": "",
      "a.d.ts": "",
    },
    "editor tsconfig next to a few TypeScript files": {
      "package.json": "{}",
      "tsconfig.json":
        '{"compilerOptions":{"checkJs":true,"allowJs":true,"noEmit":true,"strict":true}}',
      "a.js": "",
      "src/b.ts": "",
      "src/c.tsx": "",
    },
    "noEmit wins over an outDir": {
      "package.json": "{}",
      "tsconfig.json": '{"compilerOptions":{"outDir":"dist","noEmit":true}}',
      "src/a.ts": "",
    },
    "type check scripts only": {
      "package.json":
        '{"scripts":{"lint":"tsc --noEmit","typecheck":"tsc -p . --noEmit","test":"mocha"}}',
      "tsconfig.json": "{}",
      "src/a.ts": "",
    },
    "a package that only names tsc in a word": {
      "package.json": '{"scripts":{"build":"echo atsc ctsc"}}',
      "tsconfig.json": "{}",
      "src/a.ts": "",
    },
    "an unreadable extends is no signal": {
      "package.json": "{}",
      "tsconfig.json": '{"extends":"@tsconfig/node20/tsconfig.json"}',
      "src/a.ts": "",
    },
  };
  for (const [name, files] of Object.entries(plain)) {
    assert.equal(project(files).packages[0]?.buildStepReason, "", name);
  }
});

test("build step rules never read through a symlink out of the project or a huge file", () => {
  const outside = tempFolder();
  writeFileSync(
    join(outside, "tsconfig.json"),
    '{"compilerOptions":{"outDir":"dist"}}',
  );
  writeFileSync(
    join(outside, "package.json"),
    '{"scripts":{"build":"tsc"},"babel":{}}',
  );
  const huge =
    '{"compilerOptions":{"outDir":"dist"},"x":"' + "a".repeat(17 << 20) + '"}';
  const cases: Record<string, (root: string) => void> = {
    "a symlinked folder holding the extended config": (root) => {
      symlinkSync(outside, join(root, "shared"));
      writeFileSync(
        join(root, "tsconfig.json"),
        '{"extends":"./shared/tsconfig.json"}',
      );
    },
    "a symlinked tsconfig.json": (root) => {
      symlinkSync(join(outside, "tsconfig.json"), join(root, "tsconfig.json"));
    },
    "a symlinked package.json": (root) => {
      rmSync(join(root, "package.json"));
      symlinkSync(join(outside, "package.json"), join(root, "package.json"));
      writeFileSync(join(root, "tsconfig.json"), "{}");
    },
    "a huge tsconfig.json": (root) => {
      writeFileSync(join(root, "tsconfig.json"), huge);
    },
    "a huge package.json": (root) => {
      writeFileSync(join(root, "tsconfig.json"), "{}");
      writeFileSync(
        join(root, "package.json"),
        '{"x":"' + "a".repeat(17 << 20) + '","scripts":{"build":"tsc"}}',
      );
    },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const root = tempFolder();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "");
    writeFileSync(join(root, "package.json"), "{}");
    setup(root);
    const p = discover(root);
    assert.equal(p.packages.length, 1, name);
    assert.equal(
      p.packages[0]?.buildStepReason,
      "",
      `${name}: what lies outside the project or is huge is not read`,
    );
  }
});

test("the build step reason names the emit signal or the script", () => {
  const signal = project({
    "package.json": "{}",
    "tsconfig.json": '{"compilerOptions":{"outDir":"dist"}}',
    "a.ts": "",
  }).packages[0]?.buildStepReason;
  assert.equal(
    signal,
    "tsconfig.json next to TypeScript sources, with the compiler option outDir",
  );
  const script = project({
    "package.json": '{"scripts":{"build":"tsc"}}',
    "tsconfig.json": "{}",
    "a.ts": "",
  }).packages[0]?.buildStepReason;
  assert.equal(
    script,
    "tsconfig.json next to TypeScript sources, and scripts.build builds them",
  );
});

test("discover never follows a symlink out of the root", () => {
  const outside = tempFolder();
  writeFileSync(join(outside, "package.json"), "{}");
  const root = tempFolder();
  writeFileSync(join(root, "package.json"), "{}");
  symlinkSync(outside, join(root, "linked"));
  assert.equal(discover(root).packages.length, 1);
});

// Go reads package.json for install and test decisions with a plain
// os.ReadFile (install.go:28, testfiles.go:77,99), which follows every
// link. The port follows a link that stays inside the project and refuses
// one that leaves it (and says so), and reads up to 16 MiB; see traps.md.
test("a package.json linked out of the project or over 16 MiB is never read for install or test decisions, and one over 16 MiB makes the package unsupported", () => {
  const manifest = {
    packageManager: "pnpm@9.0.0",
    workspaces: ["sub"],
    scripts: {
      test: "mocha",
      "generate:api": "node scripts/gen.js",
    },
    devDependencies: { mocha: "10.0.0" },
  };
  const outside = tempFolder();
  writeFileSync(join(outside, "package.json"), JSON.stringify(manifest));
  const cases: Record<string, (root: string) => void> = {
    "a package.json symlinked to a file outside the project": (root) => {
      symlinkSync(join(outside, "package.json"), join(root, "package.json"));
    },
    "a huge package.json": (root) => {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ x: "a".repeat(17 << 20), ...manifest }),
      );
    },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const root = tempFolder();
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "package.json"), '{"name":"sub"}');
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "gen.js"), "");
    setup(root);
    const p = discover(root);
    assert.deepEqual(
      p.packages.map((x) => x.path),
      [".", "sub"],
      name,
    );
    const [top, sub] = p.packages;
    assert.equal(top?.manager, NPM, `${name}: packageManager is not read`);
    if (name.includes("symlinked")) {
      assert.deepEqual(
        top.installUnsupported,
        {
          code: "manifest_link_outside_project",
          reason:
            "the package.json is a symbolic link to a file outside the project, and js-prueffactory does not read it",
        },
        name,
      );
    } else {
      // Spec 15 (X12): a package.json over 16 MiB makes the package
      // unsupported, for install and for the lockfile Checks.
      const unsupported = {
        code: "manifest_too_large",
        reason: "package.json is larger than 16 MiB",
      };
      assert.deepEqual(top.installUnsupported, unsupported, name);
      assert.deepEqual(top.lockfileUnsupported, unsupported, name);
    }
    // Spec 19 (G6): a manifest that is not read is no "no test script": the
    // package's tests are unsupported with the reason code of the Limitation.
    assert.equal(
      top.tests?.unsupported?.code,
      "package_json_unreadable",
      `${name}: scripts.test is not read`,
    );
    assert.deepEqual(top.tests.suites, [], name);
    assert.deepEqual(
      top.limitations.map((l) => l.reason_code),
      ["package_json_unreadable"],
      name,
    );
    assert.equal(top.mochaDependency, false, `${name}: mocha is not read`);
    assert.deepEqual(top.generatorScripts, [], name);
    assert.equal(
      sub?.installUnsupported,
      null,
      `${name}: workspaces is not read`,
    );
  }
});

test("a package.json that is a link inside the project, or up to 16 MiB, is read as Go reads it", () => {
  const manifest = {
    packageManager: "pnpm@9.0.0",
    scripts: { test: "mocha" },
    devDependencies: { mocha: "10.0.0" },
  };
  const cases: Record<string, (root: string) => void> = {
    "a link to a file in another folder of the project": (root) => {
      mkdirSync(join(root, "shared"));
      writeFileSync(
        join(root, "shared", "package.json"),
        JSON.stringify(manifest),
      );
      symlinkSync("shared/package.json", join(root, "package.json"));
    },
    "a link through a linked folder": (root) => {
      mkdirSync(join(root, "real"));
      writeFileSync(
        join(root, "real", "package.json"),
        JSON.stringify(manifest),
      );
      symlinkSync("real", join(root, "alias"));
      symlinkSync("alias/package.json", join(root, "package.json"));
    },
    "a file of 2 MiB": (root) => {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ ...manifest, x: "a".repeat(2 << 20) }),
      );
    },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const root = tempFolder();
    setup(root);
    const [top] = discover(root).packages;
    assert.equal(top?.manager, "pnpm", `${name}: packageManager is read`);
    assert.equal(top.mochaDependency, true, `${name}: mocha is read`);
    assert.equal(top.tests?.suites[0]?.runner, "mocha", name);
  }
});

test("an unreadable folder fails the discovery with Go's error text", (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root reads every folder");
    return;
  }
  const root = tempFolder();
  mkdirSync(join(root, "locked"), { mode: 0o000 });
  try {
    assert.throws(() => discover(root), {
      message: `discovery: open ${join(root, "locked")}: permission denied`,
    });
  } finally {
    // So that the test kit can remove the folder.
    chmodSync(join(root, "locked"), 0o755);
  }
});
