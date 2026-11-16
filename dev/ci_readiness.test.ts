// dev/ci-readiness.sh installs the packed tarball next to a docker:dind
// service and checks a Run. These tests need no Docker daemon: the pins in
// the script are compared with the toolset's, and the script runs against a
// stand-in `docker` on the PATH that records every call, one argument per
// element, and ends the Run itself with exit code 7.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";

import { tempDir } from "../internal/testkit/fs.testutil.ts";
import { DockerCLI } from "../internal/toolset/dockercli.ts";
import { VariantAlpine, nodeImage } from "../internal/toolset/node.ts";
import { imageString } from "../internal/toolset/toolset.ts";

const scriptPath = new URL("./ci-readiness.sh", import.meta.url).pathname;
const script = readFileSync(scriptPath, "utf8");
const codeLines = script
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("#"));

// assignedImage returns the image reference a variable of the script is set to.
function assignedImage(name: string): string {
  const line = codeLines.find((l) => l.startsWith(`${name}=`));
  assert.ok(line !== undefined, `the script does not set ${name}`);
  return line.slice(name.length + 1).replace(/^["']|["']$/g, "");
}

describe("the readiness script tests what the tool ships with", () => {
  test("every image it names has a digest", () => {
    // Any `<repository>:<tag>` in code. A host such as tcp://docker:2375
    // is no image (a slash comes before it), and neither is `$cli:/path`.
    const refs = codeLines
      .join("\n")
      .match(
        /(?<![/\w$.-])[a-z][a-z0-9._-]*(?:\/[a-z0-9._-]+)*:[0-9a-z][\w.-]*(?:@sha256:[0-9a-f]+)?/g,
      );
    assert.ok(refs !== null && refs.length >= 3, "no image reference found");
    for (const ref of refs) {
      assert.match(ref, /@sha256:[0-9a-f]{64}$/, `${ref} has no digest`);
    }
    for (const name of ["NODE_IMAGE", "DIND_IMAGE", "CLI_IMAGE"]) {
      assert.match(
        assignedImage(name),
        /@sha256:[0-9a-f]{64}$/,
        `${name} has no digest`,
      );
    }
  });

  test("the Docker CLI image is the one the toolset pins", () => {
    assert.equal(assignedImage("CLI_IMAGE"), imageString(DockerCLI.image));
  });

  test("the dind image has the version of the toolset's Docker CLI", () => {
    assert.match(
      assignedImage("DIND_IMAGE"),
      new RegExp(
        `^docker:${DockerCLI.version.replaceAll(".", "\\.")}-dind@sha256:`,
      ),
    );
  });

  test("the Node image is the one the toolset pins for Node 24 on Alpine", () => {
    const pinned = nodeImage(24, VariantAlpine);
    assert.ok(pinned !== undefined);
    assert.equal(assignedImage("NODE_IMAGE"), imageString(pinned));
  });
});

// A stand-in docker: it records the arguments of each call in a file of its
// own (NUL after each argument) and answers 0, except that a `docker exec`
// that starts the tool ends with 7, so that the script stops after the Run.
const standInDockerScript = [
  "#!/bin/sh",
  'n=$(ls "$CALLS" | wc -l)',
  'f="$CALLS/$(printf %04d "$n")"',
  ': >"$f"',
  'for a in "$@"; do printf "%s\\0" "$a" >>"$f"; done',
  'case "$*" in *" js-prueffactory test "*) exit 7 ;; esac',
  "exit 0",
  "",
].join("\n");

// A stand-in node: the pack tool is replaced by a copy of a prepared
// tarball, and every other program runs on the real node.
const standInNode = (realNode: string): string =>
  [
    "#!/bin/sh",
    'case "$1" in',
    '  dev/pack/main.ts) echo "$*" >>"$PACKED"; cp "$FIXTURE_TARBALL" "$3"; exit 0 ;;',
    "esac",
    `exec '${realNode}' "$@"`,
    "",
  ].join("\n");

interface Run {
  readonly code: number | null;
  readonly stderr: string;
}

interface Setup {
  readonly dir: string;
  /** tarball is a real, small .tgz whose package.json carries a revision. */
  readonly tarball: string;
  readonly calls: () => string[][];
  readonly packed: () => string;
  readonly run: (args: string[], env?: Record<string, string>) => Run;
}

function setup(t: TestContext, manifest: Record<string, unknown> = {}): Setup {
  const dir = tempDir(t);
  const bin = join(dir, "bin");
  const callsDir = join(dir, "calls");
  mkdirSync(bin);
  mkdirSync(callsDir);
  for (const [name, text] of [
    ["docker", standInDockerScript],
    ["node", standInNode(process.execPath)],
  ] as const) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  const pkg = join(dir, "tar", "package");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "js-prueffactory",
      vcsRevision: "a".repeat(40),
      ...manifest,
    }),
  );
  const tarball = join(dir, "given.tgz");
  const made = spawnSync("tar", [
    "-czf",
    tarball,
    "-C",
    join(dir, "tar"),
    "package",
  ]);
  assert.equal(made.status, 0, String(made.stderr));
  const packedLog = join(dir, "packed.log");
  return {
    dir,
    tarball,
    calls: () =>
      readdirSync(callsDir)
        .sort()
        .map((f) =>
          readFileSync(join(callsDir, f), "utf8").split("\0").slice(0, -1),
        ),
    packed: () => {
      try {
        return readFileSync(packedLog, "utf8");
      } catch {
        return "";
      }
    },
    run: (args, env = {}) => {
      const r = spawnSync("bash", [scriptPath, ...args], {
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: dir,
          TMPDIR: dir,
          CALLS: callsDir,
          PACKED: packedLog,
          FIXTURE_TARBALL: tarball,
          ...env,
        },
        encoding: "utf8",
        timeout: 120_000,
      });
      return { code: r.status, stderr: r.stderr };
    },
  };
}

// toolCall returns the arguments of the call that started the tool, from
// the tool's name on.
function toolCall(calls: string[][]): string[] {
  const call = calls.find(
    (c) => c[0] === "exec" && c.includes("js-prueffactory"),
  );
  assert.ok(
    call !== undefined,
    `no call started the tool: ${JSON.stringify(calls)}`,
  );
  return call.slice(call.indexOf("js-prueffactory"));
}

describe("the readiness script passes --only as one argument", () => {
  for (const only of [
    "package.manifest",
    "it's",
    `a'b"c $(touch pwned) ; \`id\` \\ * two words`,
  ]) {
    test(`ONLY=${JSON.stringify(only)} reaches the tool unchanged`, (t) => {
      const s = setup(t);
      const r = s.run(["--tarball", s.tarball], { ONLY: only });
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /js-prueffactory exited with 7/);
      const args = toolCall(s.calls());
      assert.deepEqual(args.slice(args.indexOf("--only")), ["--only", only]);
    });
  }

  test("without ONLY the tool gets no --only", (t) => {
    const s = setup(t);
    s.run(["--tarball", s.tarball]);
    assert.ok(!toolCall(s.calls()).includes("--only"));
  });
});

describe("the readiness script takes a tarball that exists", () => {
  test("it installs the given tarball and does not pack", (t) => {
    const s = setup(t);
    const before = readFileSync(s.tarball);
    s.run(["--tarball", s.tarball]);
    assert.equal(s.packed(), "", "the script packed");
    assert.deepEqual(readFileSync(s.tarball), before);
    const copy = s.calls().find((c) => c[0] === "cp" && c[1] === s.tarball);
    assert.ok(
      copy !== undefined,
      "the given tarball was not copied into the tool container",
    );
  });

  test("a path without a file is a usage error and starts nothing", (t) => {
    const s = setup(t);
    const r = s.run(["--tarball", join(s.dir, "missing.tgz")]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /missing\.tgz/);
    assert.deepEqual(s.calls(), []);
  });

  test("without the option it packs as before and installs that tarball", (t) => {
    const s = setup(t);
    s.run([]);
    assert.match(s.packed(), /^dev\/pack\/main\.ts -o \S+\.tgz\n$/);
    const copy = s
      .calls()
      .find(
        (c) => c[0] === "cp" && c[2]?.endsWith(":/tmp/js-prueffactory.tgz"),
      );
    assert.ok(
      copy !== undefined,
      "no tarball was copied into the tool container",
    );
  });
});

describe("the readiness script refuses a dirty tarball", () => {
  test("a tarball packed with --allow-dirty fails before anything starts", (t) => {
    const s = setup(t, { vcsDirty: true });
    const r = s.run(["--tarball", s.tarball]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /dirty/);
    // The exit trap may remove what does not exist; nothing may be started.
    const started = s
      .calls()
      .filter(
        (c) =>
          ["create", "run", "network", "volume", "exec"].includes(c[0] ?? "") &&
          c[0] !== "rm",
      )
      .filter((c) => !(c[0] === "network" && c[1] === "rm"))
      .filter((c) => !(c[0] === "volume" && (c[1] === "rm" || c[1] === "ls")))
      .filter((c) => !(c[0] === "network" && c[1] === "ls"));
    assert.deepEqual(started, [], "the script started something");
  });

  test("a tarball without the dirty mark goes on to the Run", (t) => {
    const s = setup(t);
    const r = s.run(["--tarball", s.tarball]);
    assert.match(r.stderr, /js-prueffactory exited with 7/);
  });
});
