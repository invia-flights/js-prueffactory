import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { after, before, describe, test, type TestContext } from "node:test";

import { tempDir } from "../../internal/cli/cli.testutil.ts";
import { pack } from "./pack.ts";

// gitEnv is the environment without anything that points git at another
// repository, and with git's upward search stopped at dir's parent, so a
// temporary folder is never mistaken for part of an enclosing work tree.
function gitEnv(dir: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GIT_")) env[name] = value;
  }
  env.GIT_CEILING_DIRECTORIES = join(dir, "..");
  return env;
}

async function packIn(
  root: string,
  out: string,
  ...flags: string[]
): Promise<{ code: number; stderr: string }> {
  const stderr = new PassThrough();
  const chunks: Buffer[] = [];
  stderr.on("data", (c: Buffer) => chunks.push(c));
  const code = await pack(["-o", out, ...flags], {
    root,
    env: gitEnv(root),
    stdout: new PassThrough(),
    stderr,
  });
  return { code, stderr: Buffer.concat(chunks).toString("utf8") };
}

describe("pack usage errors print the message and the usage text and exit with 2", () => {
  const usage = "usage: node dev/pack/main.ts -o <tarball> [--allow-dirty]\n";
  const cases: [string, string[], string][] = [
    ["a missing -o", [], "-o is required"],
    ["an empty -o", ["-o", ""], "-o is required"],
    ["--allow-dirty alone", ["--allow-dirty"], "-o is required"],
    ["an unknown option", ["-o", "x.tgz", "--bogus"], "Unknown option '--bogus'"],
    ["a positional argument", ["-o", "x.tgz", "extra"], "Unexpected argument 'extra'"],
  ]; // prettier-ignore
  for (const [name, args, message] of cases) {
    test(name, async (t) => {
      const root = tempDir(t);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      stdout.on("data", (c: Buffer) => out.push(c));
      stderr.on("data", (c: Buffer) => err.push(c));
      const code = await pack(args, {
        root,
        env: gitEnv(root),
        stdout,
        stderr,
      });
      assert.equal(code, 2);
      assert.equal(Buffer.concat(out).toString("utf8"), "");
      const text = Buffer.concat(err).toString("utf8");
      assert.ok(text.startsWith("pack: "), text);
      assert.ok(text.includes(message), text);
      assert.ok(text.endsWith(usage), text);
      assert.equal(existsSync(join(root, "x.tgz")), false);
    });
  }
});

test("pack refuses a source folder outside a git work tree", async (t) => {
  const root = tempDir(t);
  const out = join(tempDir(t), "js-prueffactory.tgz");
  const { code, stderr } = await packIn(root, out);
  assert.equal(code, 1);
  assert.equal(
    stderr,
    `pack: ${root} is not in a git work tree, and the package needs the commit it is built from\n`,
  );
  assert.equal(existsSync(out), false);
});

test("pack refuses a git work tree without a commit", async (t) => {
  const root = tempDir(t);
  execFileSync("git", ["init", "--quiet", root], { env: gitEnv(root) });
  const outDir = tempDir(t);
  const { code, stderr } = await packIn(root, join(outDir, "x.tgz"));
  assert.equal(code, 1);
  assert.equal(
    stderr,
    `pack: ${root} has no commit to stamp into the package\n`,
  );
  assert.deepEqual(readdirSync(outDir), []);
});

// repoWithCommit makes a git work tree with one commit and a tracked file.
function repoWithCommit(root: string): void {
  const env = gitEnv(root);
  const git = (...args: string[]): void => {
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: root, env, stdio: "ignore" },
    );
  };
  git("init", "--quiet");
  writeFileSync(join(root, "tracked.txt"), "one\n");
  git("add", "tracked.txt");
  git("commit", "--quiet", "-m", "first");
}

test("pack refuses to stamp a work tree with uncommitted changes", async (t) => {
  const out = join(tempDir(t), "x.tgz");
  const changed = tempDir(t);
  repoWithCommit(changed);
  writeFileSync(join(changed, "tracked.txt"), "two\n");
  const a = await packIn(changed, out);
  assert.equal(a.code, 1);
  assert.equal(
    a.stderr,
    `pack: ${changed} has uncommitted changes (M tracked.txt), so the commit would not describe what is packed; commit them, or pass --allow-dirty\n`,
  );

  const untracked = tempDir(t);
  repoWithCommit(untracked);
  writeFileSync(join(untracked, "new.ts"), "export {};\n");
  const b = await packIn(untracked, out);
  assert.equal(b.code, 1);
  assert.match(b.stderr, /has uncommitted changes \(\?\? new\.ts\)/);
  assert.equal(existsSync(out), false);
});

test("--allow-dirty packs anyway, and a clean work tree needs no flag", async (t) => {
  // Neither folder has a TypeScript compiler, so the build stops there: what
  // matters is that the check for changes did not.
  const out = join(tempDir(t), "x.tgz");
  const dirty = tempDir(t);
  repoWithCommit(dirty);
  writeFileSync(join(dirty, "tracked.txt"), "two\n");
  const a = await packIn(dirty, out, "--allow-dirty");
  assert.equal(a.code, 1);
  assert.match(a.stderr, /^pack: the TypeScript compiler failed/);

  const clean = tempDir(t);
  repoWithCommit(clean);
  const b = await packIn(clean, out);
  assert.match(b.stderr, /^pack: the TypeScript compiler failed/);
});

// packableRepo makes a git work tree with one commit that holds everything
// the pack tool copies, so that a whole pack runs in a few seconds: the two
// TypeScript configurations of this repository, one source file, the data
// files, and a link to this repository's node_modules (git ignores it).
function packableRepo(t: TestContext): string {
  const root = tempDir(t);
  const files: Record<string, string> = {
    ".gitignore": "/node_modules\n",
    "package.json": JSON.stringify({
      name: "js-prueffactory",
      version: "9.9.9-test",
      type: "module",
    }),
    "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }),
    LICENSE: "license\n",
    "README.md": "readme\n",
    "internal/a.ts": "export const a = 1;\n",
    "internal/checks/config/c.json": "{}\n",
    "internal/checks/data/d.json": "{}\n",
    "internal/checks/js/h.js": "\n",
    "internal/schema/report.schema.json": "{}\n",
    "internal/toolset/npm/package.json": "{}\n",
    "internal/toolset/npm/package-lock.json": "{}\n",
    "internal/yamlv3/LICENSE": "license\n",
    "tsconfig.json": readFileSync(join(repoRoot, "tsconfig.json"), "utf8"),
    "tsconfig.build.json": readFileSync(
      join(repoRoot, "tsconfig.build.json"),
      "utf8",
    ),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
  const env = gitEnv(root);
  const commit = [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--quiet",
    "-m",
    "first",
  ];
  for (const args of [["init", "--quiet"], ["add", "."], commit]) {
    execFileSync("git", args, { cwd: root, env, stdio: "ignore" });
  }
  return root;
}

// stampOf packs root and returns the package.json that the tarball holds.
async function stampOf(
  t: TestContext,
  root: string,
  ...flags: string[]
): Promise<Record<string, unknown>> {
  const out = join(tempDir(t), "x.tgz");
  const { code, stderr } = await packIn(root, out, ...flags);
  assert.equal(code, 0, stderr);
  return JSON.parse(
    execFileSync("tar", ["-xzOf", out, "package/package.json"], {
      encoding: "utf8",
    }),
  ) as Record<string, unknown>;
}

describe("the stamp says whether the tarball was packed from a changed tree", () => {
  const commitOf = (root: string): string =>
    execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      env: gitEnv(root),
    }).trim();

  test("a changed tree packed with --allow-dirty carries the dirty flag next to the commit", async (t) => {
    const root = packableRepo(t);
    writeFileSync(join(root, "README.md"), "changed\n");
    const stamp = await stampOf(t, root, "--allow-dirty");
    assert.equal(stamp.vcsRevision, commitOf(root));
    assert.equal(stamp.vcsDirty, true);
  });

  test("an untracked file counts as a change", async (t) => {
    const root = packableRepo(t);
    writeFileSync(join(root, "new.txt"), "x\n");
    const stamp = await stampOf(t, root, "--allow-dirty");
    assert.equal(stamp.vcsDirty, true);
  });

  test("a clean tree has no dirty flag, with or without --allow-dirty", async (t) => {
    const root = packableRepo(t);
    for (const flags of [[], ["--allow-dirty"]]) {
      const stamp = await stampOf(t, root, ...flags);
      assert.equal(stamp.vcsRevision, commitOf(root));
      assert.equal("vcsDirty" in stamp, false);
    }
  });
});

test("npm pack at the repository root refuses and names the pack command", () => {
  const r = spawnSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: join(import.meta.dirname, "..", ".."),
    encoding: "utf8",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /npm run pack:tarball/);
});

// The source tree is the repository this test file belongs to.
const repoRoot = join(import.meta.dirname, "..", "..");

// allowed lists every path the tarball may contain (below npm's package/).
const allowed: readonly RegExp[] = [
  /^package\.json$/,
  /^npm-shrinkwrap\.json$/,
  /^README\.md$/,
  /^LICENSE$/,
  /^bin\/js-prueffactory\.js$/,
  /^(?:cmd|internal)\/(?:[^/]+\/)*[^/.]+\.js$/,
  /^internal\/checks\/(?:config|data|js)\/[^/]+$/,
  /^internal\/schema\/report\.schema\.json$/,
  /^internal\/toolset\/npm\/package(?:-lock)?\.json$/,
  /^internal\/yamlv3\/LICENSE$/,
];

// forbidden is what a match of allowed must still not be.
const forbidden =
  /(?:\.go$|\.go\.txt$|\.ts$|\.test\.|\.testutil\.|(?:^|\/)testdata\/|^dev\/|(?:^|\/)node_modules\/|\.node$|binding\.gyp$)/;

function listTarball(file: string): string[] {
  return execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l !== "" && !l.endsWith("/"));
}

describe("a packed tarball", () => {
  let tarball = "";
  let entries: string[] = [];
  const commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  // The whole repository is packed with --allow-dirty: its stamp says dirty
  // exactly when this work tree has changes (CI runs on a clean checkout).
  const dirty =
    execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], {
      encoding: "utf8",
    }).trim() !== "";

  const dir = tempDir({ after }, "jspf-pack-");

  before(async () => {
    tarball = join(dir, "js-prueffactory.tgz");
    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    stderr.on("data", (c: Buffer) => chunks.push(c));
    const code = await pack(["-o", tarball, "--allow-dirty"], {
      root: repoRoot,
      env: process.env,
      stdout: new PassThrough(),
      stderr,
    });
    assert.equal(code, 0, Buffer.concat(chunks).toString("utf8"));
    entries = listTarball(tarball);
    mkdirSync(join(dir, "x"));
    execFileSync("tar", ["-x", "-z", "-f", tarball, "-C", join(dir, "x")]);
  });

  function packed(path: string): Buffer {
    return readFileSync(join(dir, "x", "package", path));
  }

  test("contains only emitted JavaScript, helpers and data files", () => {
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      assert.ok(entry.startsWith("package/"), entry);
      const path = entry.slice("package/".length);
      assert.ok(
        allowed.some((re) => re.test(path)) && !forbidden.test(path),
        `${path} is not allowed in the tarball`,
      );
    }
  });

  test("contains the command and every data file the code reads", () => {
    const paths = new Set(entries.map((e) => e.slice("package/".length)));
    const want = [
      "bin/js-prueffactory.js",
      "cmd/js-prueffactory/main.js",
      "internal/cli/cli.js",
      "npm-shrinkwrap.json",
      "LICENSE",
      "internal/yamlv3/LICENSE",
      ...dataFiles(),
    ];
    for (const path of want) assert.ok(paths.has(path), `${path} is missing`);
  });

  test("emits JavaScript with rewritten relative imports", () => {
    const main = packed("cmd/js-prueffactory/main.js").toString("utf8");
    assert.match(main, /from "\.\.\/\.\.\/internal\/cli\/cli\.js"/);
    const bin = packed("bin/js-prueffactory.js").toString("utf8");
    assert.ok(bin.startsWith("#!/usr/bin/env node\n"));
    assert.match(bin, /import\("\.\.\/cmd\/js-prueffactory\/main\.js"\)/);
    for (const entry of entries.filter((e) => e.endsWith(".js"))) {
      if (entry.includes("/internal/checks/js/")) continue;
      const text = packed(entry.slice("package/".length)).toString("utf8");
      // An import or export statement, or a dynamic import, of a relative
      // .ts file; comments may still name one.
      assert.doesNotMatch(
        text,
        // eslint-disable-next-line regexp/no-super-linear-move -- reads the packed sources of this repository, which are not untrusted input
        /^[^/\n]*from "\.{1,2}\/[^"]*\.ts";$|import\("\.{1,2}\/[^"]*\.ts"\)/m,
        entry,
      );
    }
  });

  test("stamps the commit and the version into package.json", () => {
    const manifest = JSON.parse(
      packed("package.json").toString("utf8"),
    ) as Record<string, unknown>;
    const source = JSON.parse(
      readFileSync(join(repoRoot, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(manifest.name, "js-prueffactory");
    assert.equal(manifest.version, source.version);
    assert.equal(manifest.vcsRevision, commit);
    assert.equal(manifest.vcsDirty, dirty ? true : undefined);
    assert.deepEqual(manifest.bin, {
      "js-prueffactory": "bin/js-prueffactory.js",
    });
    assert.deepEqual(manifest.engines, source.engines);
    assert.deepEqual(manifest.dependencies, source.dependencies);
    assert.equal(manifest.type, "module");
    assert.equal(manifest.devDependencies, undefined);
    assert.equal(manifest.scripts, undefined);
  });

  // The emitted code runs against the repository's node_modules, which hold
  // the same runtime dependencies as the shrinkwrap.
  function linkDependencies(): string {
    const pkg = join(dir, "x", "package");
    if (!existsSync(join(pkg, "node_modules"))) {
      symlinkSync(join(repoRoot, "node_modules"), join(pkg, "node_modules"));
    }
    return pkg;
  }

  test("the emitted code reports the stamped commit as its producer", async () => {
    const pkg = linkDependencies();
    const emitted = (await import(
      pathToFileURL(join(pkg, "internal", "engine", "assemble.js")).href
    )) as typeof import("../../internal/engine/assemble.ts");
    assert.deepEqual(emitted.producer(), {
      name: "js-prueffactory",
      version: "0.1.0-dev",
      vcs_revision: commit,
      vcs_dirty: dirty,
    });
  });

  test("the emitted command prints the stamped commit as its version line", (t) => {
    const pkg = linkDependencies();
    for (const flag of ["version", "--version"]) {
      const r = spawnSync(
        process.execPath,
        [join(pkg, "bin", "js-prueffactory.js"), flag],
        {
          cwd: tempDir(t),
          env: { PATH: tempDir(t), XDG_STATE_HOME: tempDir(t) },
        },
      );
      assert.equal(r.status, 0, r.stderr.toString("utf8"));
      assert.equal(r.stderr.toString("utf8"), "");
      assert.equal(
        r.stdout.toString("utf8"),
        `js-prueffactory 0.1.0-dev ${commit}${dirty ? " dirty" : ""}\n`,
      );
    }
  });

  test("the emitted command ends the line with dirty only for a stamp that says so", (t) => {
    const pkg = linkDependencies();
    const file = join(pkg, "package.json");
    const original = readFileSync(file, "utf8");
    const stamp = JSON.parse(original) as Record<string, unknown>;
    const versionLine = (): string => {
      const r = spawnSync(
        process.execPath,
        [join(pkg, "bin", "js-prueffactory.js"), "version"],
        {
          cwd: tempDir(t),
          env: { PATH: tempDir(t), XDG_STATE_HOME: tempDir(t) },
        },
      );
      assert.equal(r.status, 0, r.stderr.toString("utf8"));
      return r.stdout.toString("utf8");
    };
    try {
      // The packer's own stamp is tested above; this is the reader of it.
      writeFileSync(file, JSON.stringify({ ...stamp, vcsDirty: true }));
      assert.equal(
        versionLine(),
        `js-prueffactory 0.1.0-dev ${commit} dirty\n`,
      );
      delete stamp.vcsDirty;
      writeFileSync(file, JSON.stringify(stamp));
      assert.equal(versionLine(), `js-prueffactory 0.1.0-dev ${commit}\n`);
    } finally {
      writeFileSync(file, original);
    }
  });

  test("the emitted command lists the Checks from another folder", (t) => {
    const pkg = linkDependencies();
    const project = join(repoRoot, "testdata", "projects", "clean-mocha");
    const r = spawnSync(
      process.execPath,
      [
        join(pkg, "bin", "js-prueffactory.js"),
        "list-checks",
        "--format",
        "json",
        project,
      ],
      {
        cwd: tempDir(t),
        env: { PATH: tempDir(t), XDG_STATE_HOME: tempDir(t) },
      },
    );
    assert.equal(r.status, 0, r.stderr.toString("utf8"));
    const listing = JSON.parse(r.stdout.toString("utf8")) as {
      checks: { id: string }[];
    };
    assert.ok(listing.checks.some((c) => c.id === "package.manifest"));
  });

  test("pins the runtime dependencies of the lockfile in a shrinkwrap", () => {
    const shrinkwrap = JSON.parse(
      packed("npm-shrinkwrap.json").toString("utf8"),
    ) as Lockfile;
    const lock = readLockfile();
    const runtime = Object.keys(lock.packages)
      .filter((k) => k !== "" && lock.packages[k]?.dev !== true)
      .sort();
    assert.ok(runtime.includes("node_modules/ajv"));
    // Mocha is a development dependency of the helper tests (spec 23).
    assert.equal(runtime.includes("node_modules/mocha"), false);
    assert.equal(
      Object.keys(shrinkwrap.packages).includes("node_modules/mocha"),
      false,
    );
    assert.deepEqual(
      Object.keys(shrinkwrap.packages)
        .filter((k) => k !== "")
        .sort(),
      runtime,
    );
    for (const name of runtime) {
      assert.deepEqual(shrinkwrap.packages[name], lock.packages[name]);
    }
    assert.equal(shrinkwrap.packages[""]?.devDependencies, undefined);
  });
});

interface LockEntry {
  dev?: boolean;
  hasInstallScript?: boolean;
  devDependencies?: unknown;
}

interface Lockfile {
  packages: Record<string, LockEntry | undefined>;
}

function readLockfile(): Lockfile {
  return JSON.parse(
    readFileSync(join(repoRoot, "package-lock.json"), "utf8"),
  ) as Lockfile;
}

test("no runtime dependency has install scripts or native addons", () => {
  const lock = readLockfile();
  const manifest = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.equal(manifest.scripts?.[hook], undefined, `package script ${hook}`);
  }
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name === "" || entry?.dev === true) continue;
    assert.notEqual(
      entry?.hasInstallScript,
      true,
      `${name} has install scripts`,
    );
    // A native addon is built by node-gyp from a binding.gyp, or ships a
    // prebuilt .node file.
    const folder = join(repoRoot, name);
    for (const file of readdirSync(folder, {
      recursive: true,
      encoding: "utf8",
    })) {
      assert.ok(
        !file.endsWith(".node") && !file.endsWith("binding.gyp"),
        `${name} ships ${file}`,
      );
    }
  }
});

// dataFiles returns every file a runtime module reads from its own folder
// with new URL("<literal>", import.meta.url), relative to the repository root.
function dataFiles(): string[] {
  const found: string[] = [];
  for (const top of ["cmd", "internal"]) {
    for (const rel of readdirSync(join(repoRoot, top), {
      recursive: true,
      encoding: "utf8",
    })) {
      const file = `${top}/${rel}`;
      if (
        !file.endsWith(".ts") ||
        file.endsWith(".test.ts") ||
        file.endsWith(".testutil.ts") ||
        file.includes("/testdata/")
      ) {
        continue;
      }
      const text = readFileSync(join(repoRoot, file), "utf8");
      for (const m of text.matchAll(
        /new URL\(\s*"([^"]+)",\s*import\.meta\.url,?\s*\)/g,
      )) {
        found.push(posix.join(posix.dirname(file), m[1] ?? ""));
      }
    }
  }
  assert.ok(found.includes("internal/schema/report.schema.json"));
  return found;
}
