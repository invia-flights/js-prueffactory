import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import { join } from "node:path";
import { describe, test } from "node:test";

import { standInDocker } from "../testkit/docker.testutil.ts";
import { call, project, tempDir } from "./cli.testutil.ts";
import { main } from "./cli.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInEnv } from "./standin_run.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

// Seam A: what the front end prints for an error. A usage error is one line
// under the tool's name. Every other error is an internal error: a block that
// starts with "internal error:" and shows the stack. Both exit with 3.

describe("every usage error of the front end", () => {
  const cases: {
    name: string;
    args: (dir: string, extra: string) => string[];
  }[] = [
    { name: "a missing path", args: () => ["test"] },
    { name: "an empty path", args: () => ["test", ""] },
    { name: "an empty path of list-checks", args: () => ["list-checks", ""] },
    { name: "an unknown flag", args: (d) => ["test", d, "--bogus"] },
    { name: "a bad --format", args: (d) => ["test", d, "--format", "xml"] },
    { name: "a bad --budget", args: (d) => ["test", d, "--budget", "soon"] },
    {
      name: "a Budget below the smallest",
      args: (d) => ["test", d, "--budget", "1m"],
    },
    {
      name: "a flag given twice",
      args: (d) => ["test", d, "--format", "json", "--format", "json"],
    },
    {
      name: "an empty --output-dir",
      args: (d) => ["test", d, "--output-dir", ""],
    },
    {
      name: "a path that is not there",
      args: (_d, x) => ["test", join(x, "nope")],
    },
    {
      name: "an unknown Check",
      args: (d) => ["test", d, "--only", "no.such.check"],
    },
    {
      name: "an unknown Check in list-checks",
      args: (d) => ["list-checks", d, "--only", "no.such.check"],
    },
    {
      name: "a report folder that is not empty",
      args: (d, x) => {
        const full = join(x, "full");
        mkdirSync(full);
        writeFileSync(join(full, "file"), "x");
        return ["test", d, "--output-dir", full];
      },
    },
  ];
  for (const c of cases) {
    test(`${c.name} prints one line without a stack and exits 3`, async (t) => {
      const dir = project(t);
      const r = await call(noDocker(t), ...c.args(dir, tempDir(t)));

      assert.equal(r.code, 3, r.stderr);
      assert.equal(r.stdout, "");
      const own = r.stderr
        .split("\n")
        .filter((l) => l.startsWith("js-prueffactory:"));
      assert.equal(own.length, 1, r.stderr);
      assert.ok(!r.stderr.includes("internal error"), r.stderr);
      assert.doesNotMatch(r.stderr, /\n {4}at /, "a stack");
    });
  }

  test("a temporary folder inside the project prints one line without a stack and exits 3", async (t) => {
    const dir = project(t);
    const inside = join(dir, "tmp");
    mkdirSync(inside);
    const r = await call(noDocker(t, { TMPDIR: inside }), "test", dir);

    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /lies inside the project/);
    assert.ok(!r.stderr.includes("internal error"), r.stderr);
    assert.doesNotMatch(r.stderr, /\n {4}at /, "a stack");
  });
});

class Capture extends Writable {
  text = "";
  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: (error?: Error | null) => void,
  ): void {
    this.text += chunk.toString("utf8");
    done();
  }
}

test("an error that is not a usage error prints an internal error block with the stack, exits 3 and leaves no report folder", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const docker = standInDocker(t, {});
  const tmp = tempDir(t);
  const out = join(tempDir(t), "made", "by", "the", "run");
  const env = standInEnv(t, docker, tmp);
  // Nothing in the tool expects the lookup of the PATH for the Git reader to
  // fail: it happens when the engine starts, after the Docker check and the
  // sweeps, outside every handler of the Run.
  const getenv = (name: string): string => {
    if (name === "PATH" && docker.calls().length > 0) {
      throw new Error("the environment could not be read");
    }
    return env[name] ?? "";
  };
  const stdout = new Capture();
  const stderr = new Capture();

  const code = await main(
    ["test", original, "--output-dir", out],
    getenv,
    stdout,
    stderr,
    new AbortController().signal,
  );

  assert.equal(code, 3, stderr.text);
  assert.equal(stdout.text, "");
  const at = stderr.text.indexOf("\ninternal error: ");
  assert.ok(at >= 0, stderr.text);
  const block = stderr.text.slice(at + 1);
  assert.match(block, /^internal error: .*the environment could not be read/);
  assert.match(block, /\n {4}at /, "no stack");
  assert.equal(existsSync(out), false, "the report folder is left");
  assert.equal(existsSync(join(out, "..", "..", "..", "..", "made")), false);
  assert.deepEqual(readdirSync(tmp), []);
  docker.assertNothingLeft();
});
