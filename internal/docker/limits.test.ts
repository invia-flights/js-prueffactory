import assert from "node:assert/strict";
import { test } from "node:test";

import { never, standInDriver } from "./docker.testutil.ts";
import type { ContainerSpec } from "./driver.ts";

test("every container is limited to two CPUs and four gigabytes", async (t) => {
  const cases: {
    name: string;
    spec: Partial<ContainerSpec>;
    want: string[];
    not?: string;
  }[] = [
    {
      name: "unset limits get the defaults",
      spec: {},
      want: ["--cpus 2", "--memory 4096m"],
    },
    {
      name: "a Service may ask for less",
      spec: { cpus: 1, memoryMB: 1024 },
      want: ["--cpus 1", "--memory 1024m"],
    },
    {
      name: "nothing may ask for more",
      spec: { cpus: 8, memoryMB: 16384 },
      want: ["--cpus 2", "--memory 4096m"],
      not: "--cpus 8",
    },
    {
      name: "a fraction of a CPU is written as Go writes it",
      spec: { cpus: 0.5, memoryMB: 256 },
      want: ["--cpus 0.5", "--memory 256m"],
    },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async (st) => {
      const { d, rec } = standInDriver(st);
      await d.runContainer(never, {
        ...tc.spec,
        image: "node@sha256:x",
        cmd: ["true"],
        network: "none",
      });
      const create = rec.createCall();
      for (const w of tc.want) {
        assert.ok(create.includes(w), `create call ${create} lacks ${w}`);
      }
      if (tc.not !== undefined) {
        assert.ok(!create.includes(tc.not), `create call ${create}`);
      }
    });
  }
});

// A container may use as much swap as the memory limit leaves it: with only
// --memory, Docker lets a container use as much swap again, and a program that
// allocates without end pushes the host into swap before it is stopped. With
// no log options, the daemon's json-file driver keeps the whole output of a
// container, which a Suite that prints for half an hour turns into a full disk.
const swapAndLog = (memory: string): string[] => [
  `--memory-swap ${memory}`,
  "--log-driver json-file",
  "--log-opt max-size=64m",
  "--log-opt max-file=2",
];

test("a Check container has no swap beyond its memory and a capped log", async (t) => {
  const cases: {
    name: string;
    spec: Partial<ContainerSpec>;
    memory: string;
  }[] = [
    { name: "the default limit", spec: {}, memory: "4096m" },
    { name: "a smaller limit", spec: { memoryMB: 256 }, memory: "256m" },
    {
      name: "a limit above the maximum is lowered, and so is the swap",
      spec: { memoryMB: 16384 },
      memory: "4096m",
    },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async (st) => {
      const { d, rec } = standInDriver(st);
      await d.runContainer(never, {
        ...tc.spec,
        image: "node@sha256:x",
        cmd: ["true"],
        network: "none",
      });
      const create = rec.createCall();
      for (const w of swapAndLog(tc.memory)) {
        assert.ok(create.includes(w), `create call ${create} lacks ${w}`);
      }
      assert.ok(create.includes(`--memory ${tc.memory} `), create);
    });
  }
});

test("a Service container has no swap beyond its memory and a capped log", async (t) => {
  const { d, rec } = standInDriver(t);
  await d.startService(never, {
    name: "pg",
    alias: "postgres",
    image: "postgres@sha256:x",
    network: "jspf-run-exec",
  });
  const create = rec.createCall();
  for (const w of swapAndLog("1024m")) {
    assert.ok(create.includes(w), `create call ${create} lacks ${w}`);
  }
});
