// Seam A without Docker: list-checks and an interrupt or a closed stdout
// (spec 16, ticket 02). The process-seam tests of the same behaviour are in
// cmd/js-prueffactory/list_checks.process.test.ts.
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";

import { main } from "./cli.ts";
import { project } from "./cli.testutil.ts";
import { longListingProject } from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";

type Answer = "ok" | "fail" | "hang";

// Sink is a stdout with a tiny buffer, so that every write waits for the
// reader. onWrite says what the reader does with the nth chunk.
class Sink extends Writable {
  readonly chunks: Buffer[] = [];
  readonly #onWrite: (n: number) => Answer;

  constructor(onWrite: (n: number) => Answer) {
    super({ highWaterMark: 1 });
    this.#onWrite = onWrite;
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: (error?: Error | null) => void,
  ): void {
    this.chunks.push(chunk);
    const answer = this.#onWrite(this.chunks.length);
    if (answer === "ok") {
      setImmediate(done);
    } else if (answer === "fail") {
      done(new Error("write EPIPE"));
    }
    // "hang": the reader does not read, done is never called.
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

class Quiet extends Writable {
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

function listChecks(
  t: TestContext,
  dir: string,
  stdout: Writable,
  stderr: Writable,
  signal: AbortSignal,
): Promise<number> {
  const env = noDocker(t);
  return main(
    ["list-checks", dir],
    (name) => env[name] ?? "",
    stdout,
    stderr,
    signal,
  );
}

test("list-checks with a signal that is already aborted returns 130 and prints no row", async (t) => {
  const ctl = new AbortController();
  ctl.abort();
  const stdout = new Quiet();
  const stderr = new Quiet();

  const code = await listChecks(t, project(t), stdout, stderr, ctl.signal);

  assert.equal(code, 130);
  assert.equal(stdout.text, "");
  assert.equal(stderr.text, "");
});

test("list-checks that is interrupted while its output waits for the reader returns 130 and writes nothing more", async (t) => {
  const ctl = new AbortController();
  const stdout = new Sink(() => "hang");
  const stderr = new Quiet();

  const done = listChecks(t, longListingProject(t), stdout, stderr, ctl.signal);
  while (stdout.chunks.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  ctl.abort();
  const code = await done;

  assert.equal(code, 130);
  assert.equal(stdout.chunks.length, 1);
  assert.ok(stdout.destroyed, "output that waits for a reader is dropped");
  assert.equal(stderr.text, "");
});

test("list-checks that is interrupted between two chunks returns 130 and writes nothing more", async (t) => {
  const ctl = new AbortController();
  const stdout = new Sink((n) => {
    if (n === 2) {
      ctl.abort();
    }
    return "ok";
  });

  const code = await listChecks(
    t,
    longListingProject(t),
    stdout,
    new Quiet(),
    ctl.signal,
  );

  assert.equal(code, 130);
  assert.equal(stdout.chunks.length, 2);
});

test("list-checks into a stdout that fails after the first chunk stops writing and returns 0", async (t) => {
  const stdout = new Sink((n) => (n === 1 ? "fail" : "ok"));
  stdout.on("error", () => undefined);
  const stderr = new Quiet();

  const code = await listChecks(
    t,
    longListingProject(t),
    stdout,
    stderr,
    new AbortController().signal,
  );

  assert.equal(code, 0);
  assert.equal(stdout.chunks.length, 1);
  assert.equal(stderr.text, "");
  assert.ok(
    stdout.text().startsWith("# js-prueffactory list-checks\n"),
    "the first chunk is whole",
  );
});

test("a long listing comes in chunks that end at a line end and lose nothing", async (t) => {
  const stdout = new Sink(() => "ok");

  const code = await listChecks(
    t,
    longListingProject(t),
    stdout,
    new Quiet(),
    new AbortController().signal,
  );

  assert.equal(code, 0);
  assert.ok(stdout.chunks.length > 1, "several chunks");
  for (const chunk of stdout.chunks) {
    assert.ok(chunk.length > 0);
    assert.equal(chunk[chunk.length - 1], 0x0a, "a chunk ends at a line end");
  }
  const text = stdout.text();
  assert.ok(text.startsWith("# js-prueffactory list-checks\n"));
  // The Context of the last package is in the listing.
  assert.match(text, /\bp59\b/);
});
