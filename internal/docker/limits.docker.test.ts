import assert from "node:assert/strict";
import { test } from "node:test";

import { serviceFamilyOf } from "../toolset/services.ts";
import { imageRef } from "../toolset/toolset.ts";
import { NetworkNone } from "./driver.ts";
import { docker, never, realDriver, sleep } from "./realdocker.testutil.ts";

test("a running container has two CPUs and four gigabytes", async (t) => {
  const { d, image, runID } = await realDriver(t, "driver-limits");

  // The spec asks for no limits at all.
  const done = d.runContainer(never, {
    network: NetworkNone,
    name: "limited",
    image,
    cmd: ["sleep", "4"],
  });
  const name = `jspf-${runID}-limited`;
  let out = "";
  for (const until = Date.now() + 5000; Date.now() < until;) {
    out = docker(
      "inspect",
      "--format",
      "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}",
      name,
    ).stdout.trim();
    if (out !== "") {
      break;
    }
    await sleep(100);
  }
  assert.equal(out, "2000000000 4294967296");
  await done;
});

// inspectOf reads what the daemon recorded for a container of the Run,
// polling until the container exists.
async function inspectOf(name: string, format: string): Promise<string> {
  let out = "";
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    out = docker("inspect", "--format", format, name).stdout.trim();
    if (out !== "") {
      break;
    }
    await sleep(100);
  }
  return out;
}

const limitsFormat =
  "{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} " +
  "{{.HostConfig.LogConfig.Type}} " +
  '{{index .HostConfig.LogConfig.Config "max-size"}} ' +
  '{{index .HostConfig.LogConfig.Config "max-file"}}';

test("a Check container and a Service container have no swap beyond their memory and a capped log", async (t) => {
  const { d, image, runID } = await realDriver(t, "driver-swap");

  const done = d.runContainer(never, {
    network: NetworkNone,
    name: "limited",
    image,
    cmd: ["sleep", "4"],
  });
  assert.equal(
    await inspectOf(`jspf-${runID}-limited`, limitsFormat),
    "4294967296 4294967296 json-file 64m 2",
  );
  await done;

  const fam = serviceFamilyOf("valkey/valkey");
  assert.ok(fam, "no valkey family");
  const svcImage = imageRef(fam.image);
  await d.pull(never, svcImage);
  const net = await d.createNetwork(never, "swapnet", true);
  const svc = await d.startService(never, {
    name: "svc-redis",
    alias: "redis",
    image: svcImage,
    network: net,
  });
  assert.equal(
    await inspectOf(svc, limitsFormat),
    "1073741824 1073741824 json-file 64m 2",
  );
  await d.removeService(svc);
  await d.removeNetwork(net);
});

test("a process that allocates past its memory limit is killed", async (t) => {
  const { d, image } = await realDriver(t, "driver-oom");
  const started = Date.now();
  const res = await d.runContainer(never, {
    network: NetworkNone,
    image,
    memoryMB: 128,
    cmd: [
      "node",
      "-e",
      "const held = []; for (;;) held.push(Buffer.alloc(1 << 20, 1));",
    ],
  });
  assert.equal(res.oomKilled, true, res.stderr.toString());
  assert.equal(res.exitCode, 137);
  // Generous: a daemon that lets the container swap takes longer, and a host
  // without swap kills it within seconds.
  assert.ok(Date.now() - started < 120_000, "the container was not stopped");
});

test("the output of a container reaches the tool as before, below and above the log cap", async (t) => {
  const { d, image } = await realDriver(t, "driver-logcap");

  // Below the cap: every byte, in order.
  const small = await d.runContainer(never, {
    network: NetworkNone,
    image,
    cmd: [
      "sh",
      "-c",
      "echo first; head -c 1048576 /dev/zero | tr '\\0' x; echo; echo last >&2; echo last",
    ],
  });
  assert.equal(small.exitCode, 0);
  assert.equal(
    small.stdout.toString(),
    "first\n" + "x".repeat(1048576) + "\nlast\n",
  );
  assert.equal(small.stderr.toString(), "last\n");
  assert.equal(small.stdoutTruncated, false);

  // Above the cap of the daemon's log (two files of 64 MiB): the attached
  // stream is not the log, so the tool keeps its 32 MiB per stream, from the
  // start, as always.
  const big = await d.runContainer(never, {
    network: NetworkNone,
    image,
    cmd: [
      "sh",
      "-c",
      "echo first; head -c 209715200 /dev/zero | tr '\\0' x; echo; echo last",
    ],
  });
  assert.equal(big.exitCode, 0);
  assert.equal(big.stdoutTruncated, true);
  assert.equal(big.stdout.length, 32 << 20);
  assert.equal(big.stdout.subarray(0, 6).toString(), "first\n");
});

test("the tail of a Service log is the same as before, also after output above the log cap", async (t) => {
  const { d } = await realDriver(t, "driver-svclog");
  const fam = serviceFamilyOf("valkey/valkey");
  assert.ok(fam, "no valkey family");
  const image = imageRef(fam.image);
  await d.pull(never, image);
  const net = await d.createNetwork(never, "lognet", true);
  const svc = await d.startService(never, {
    name: "svc-redis",
    alias: "redis",
    image,
    network: net,
  });
  for (const until = Date.now() + 30_000; ;) {
    const res = await d.exec(never, svc, ...fam.probe);
    if (res.exitCode === 0) {
      break;
    }
    assert.ok(Date.now() < until, "the Service never became ready");
    await sleep(200);
  }
  const before = await d.logs(never, svc);
  assert.match(before, /Ready to accept connections/);

  // 200 MiB written to the Service's own stdout, then a last line.
  const flood = await d.exec(
    never,
    svc,
    "sh",
    "-c",
    "yes 'service log line' | head -c 209715200 > /proc/1/fd/1; echo TAIL-MARKER > /proc/1/fd/1",
  );
  assert.equal(flood.exitCode, 0, flood.stderr.toString());
  const after = await d.logs(never, svc);
  const lines = after.split("\n");
  assert.ok(lines.length <= 40, `${String(lines.length)} lines`);
  assert.equal(lines.at(-1), "TAIL-MARKER");
  await d.removeService(svc);
  await d.removeNetwork(net);
});
