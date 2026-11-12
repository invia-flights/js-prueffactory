import assert from "node:assert/strict";
import { test } from "node:test";

import { maxCapture } from "./common.ts";
import { never, standInDriver } from "./docker.testutil.ts";

// What the Driver says about a container whose output reached the limit that
// it keeps (spec "Survive hostile input", D7). The container is an answer of
// the stand-in docker.

const spec = { image: "node@sha256:x", cmd: ["print"], network: "none" };

test("output of exactly the limit is kept whole and is not flagged", async (t) => {
  const { d } = standInDriver(t, {
    containers: [
      {
        match: { cmd: "print" },
        stdout: Buffer.alloc(maxCapture, "a"),
        stderr: "warning\n",
      },
    ],
  });
  const res = await d.runContainer(never, spec);
  assert.equal(res.stdout.length, maxCapture);
  assert.equal(res.stdoutTruncated, false);
  assert.equal(res.stderrTruncated, false);
});

test("output of one byte more than the limit is cut at the limit and flagged for stdout only", async (t) => {
  const { d } = standInDriver(t, {
    containers: [
      {
        match: { cmd: "print" },
        stdout: Buffer.alloc(maxCapture + 1, "a"),
        stderr: "warning\n",
      },
    ],
  });
  const res = await d.runContainer(never, spec);
  assert.equal(res.stdout.length, maxCapture);
  assert.equal(res.stdoutTruncated, true);
  assert.equal(res.stderrTruncated, false);
  assert.equal(res.stderr.toString(), "warning\n");
});

test("the flag of stderr is its own", async (t) => {
  const { d } = standInDriver(t, {
    containers: [
      {
        match: { cmd: "print" },
        stdout: "{}",
        stderr: Buffer.alloc(maxCapture + 10, "e"),
      },
    ],
  });
  const res = await d.runContainer(never, spec);
  assert.equal(res.stdoutTruncated, false);
  assert.equal(res.stderrTruncated, true);
  assert.equal(res.stdout.toString(), "{}");
});
