import assert from "node:assert/strict";
import { test } from "node:test";

import {
  callWords,
  clampLimits,
  environmentFlags,
  isOwnedName,
} from "./common.ts";

// One table per function that the Driver and the Service code share (spec 25,
// ticket 09, finding D15). Each holds the cases of the former copies.

test("a name is owned when it is jspf- and a word that cannot start like an option", () => {
  const cases: { name: string; want: boolean }[] = [
    // names this tool gives
    { name: "jspf-20261025T101500Z-x-aaaa-net", want: true },
    { name: "jspf-20261025T101500Z-x-aaaa-svc-c-0002-redis", want: true },
    { name: "jspf-cache-npm", want: true },
    { name: "jspf-toolset-b0773c512a62", want: true },
    { name: "jspf-a.b_c-d", want: true },
    // host paths, other people's resources, a name that is not a word
    { name: "", want: false },
    { name: "jspf-", want: false },
    { name: "jspf--x", want: false },
    { name: "jspf-.x", want: false },
    { name: "jspf", want: false },
    { name: "/Users/me/project", want: false },
    { name: "./relative", want: false },
    { name: "../up", want: false },
    { name: "~/home", want: false },
    { name: "name with space", want: false },
    { name: "jspf-a b", want: false },
    { name: "jspf-a/b", want: false },
    { name: "jspf-a:b", want: false },
    { name: "jspf-a\n", want: false },
    { name: "-jspf-a", want: false },
    { name: "my-jspf-a", want: false },
    { name: "bridge", want: false },
    { name: "host", want: false },
  ];
  for (const c of cases) {
    assert.equal(isOwnedName(c.name), c.want, JSON.stringify(c.name));
  }
});

test("a container is limited to what it asked for, and never to more than the most", () => {
  const most = { cpus: 2, memoryMB: 4096 };
  const cases: {
    name: string;
    want: { cpus?: number; memoryMB?: number };
    got: { cpus: number; memoryMB: number };
  }[] = [
    { name: "nothing asked", want: {}, got: { cpus: 2, memoryMB: 4096 } },
    {
      name: "zero is nothing asked",
      want: { cpus: 0, memoryMB: 0 },
      got: { cpus: 2, memoryMB: 4096 },
    },
    {
      name: "below zero is nothing asked",
      want: { cpus: -1, memoryMB: -512 },
      got: { cpus: 2, memoryMB: 4096 },
    },
    {
      name: "less than the most is kept",
      want: { cpus: 1, memoryMB: 1024 },
      got: { cpus: 1, memoryMB: 1024 },
    },
    {
      name: "a fraction of a CPU is kept",
      want: { cpus: 0.5, memoryMB: 256 },
      got: { cpus: 0.5, memoryMB: 256 },
    },
    {
      name: "exactly the most is kept",
      want: { cpus: 2, memoryMB: 4096 },
      got: { cpus: 2, memoryMB: 4096 },
    },
    {
      name: "more than the most is lowered",
      want: { cpus: 8, memoryMB: 16384 },
      got: { cpus: 2, memoryMB: 4096 },
    },
    {
      name: "one of the two is lowered and the other kept",
      want: { cpus: 8, memoryMB: 256 },
      got: { cpus: 2, memoryMB: 256 },
    },
    {
      name: "only the memory asked",
      want: { memoryMB: 512 },
      got: { cpus: 2, memoryMB: 512 },
    },
  ];
  for (const c of cases) {
    assert.deepEqual(clampLimits(c.want, most), c.got, c.name);
  }
  // The Service code has its own most.
  assert.deepEqual(clampLimits({ cpus: 4 }, { cpus: 1, memoryMB: 1024 }), {
    cpus: 1,
    memoryMB: 1024,
  });
});

test("an environment is refused for a name that is not a word, and for a value with a NUL byte", () => {
  const secret = "sk_prod_common_env_4c1d7a90";
  const bad: { env: Record<string, string>; tail: string }[] = [
    { env: { "A=B --privileged": "x" }, tail: "" },
    { env: { "--privileged": "x" }, tail: "" },
    { env: { "-e": "x" }, tail: "" },
    { env: { "1A": "x" }, tail: "" },
    { env: { "A-B": "x" }, tail: "" },
    { env: { "A B": "x" }, tail: "" },
    { env: { "A=": "x" }, tail: "" },
    { env: { "": "x" }, tail: "" },
    { env: { "A\n": "x" }, tail: "" },
    {
      env: { POSTGRES_PASSWORD: `${secret}\0tail` },
      tail: ": its value holds a NUL byte",
    },
  ];
  for (const who of ["container", "Service"] as const) {
    for (const b of bad) {
      const name = Object.keys(b.env)[0] ?? "";
      assert.throws(
        () => environmentFlags(b.env, who),
        (err: Error) => {
          assert.equal(
            err.message,
            `refusing to pass the environment variable ${JSON.stringify(name)} to a ${who}${b.tail}`,
          );
          assert.ok(!err.message.includes(secret));
          return true;
        },
        `${who} ${JSON.stringify(name)}`,
      );
    }
  }
});

test("a valid environment becomes --env flags in byte order of the names", () => {
  assert.deepEqual(environmentFlags(undefined, "container"), []);
  assert.deepEqual(environmentFlags({}, "Service"), []);
  assert.deepEqual(
    environmentFlags(
      { b: "2", _x: "", A1: "a=b c", B: "1", a: "=" },
      "container",
    ),
    [
      "--env",
      "A1=a=b c",
      "--env",
      "B=1",
      "--env",
      "_x=",
      "--env",
      "a==",
      "--env",
      "b=2",
    ],
  );
});

test("a call is told in words: the action and the kind of resource, no command, flag or argument", () => {
  const cases: { args: string[]; want: string }[] = [
    {
      args: ["pull", "--quiet", "alpine@sha256:abc"],
      want: "pulling the image",
    },
    {
      args: ["image", "inspect", "--format", "{{.Id}}", "x"],
      want: "looking for the image",
    },
    {
      args: ["create", "--name", "jspf-x", "--env", "K=sk_prod_a1b2c3d4"],
      want: "creating the container",
    },
    { args: ["start", "--attach", "jspf-x"], want: "starting the container" },
    {
      args: ["rm", "--force", "--volumes", "jspf-x"],
      want: "removing the container",
    },
    { args: ["volume", "create", "jspf-v"], want: "creating the volume" },
    {
      args: ["volume", "rm", "--force", "jspf-v"],
      want: "removing the volume",
    },
    {
      args: ["network", "create", "--internal", "jspf-n"],
      want: "creating the network",
    },
    { args: ["network", "rm", "jspf-n"], want: "removing the network" },
    {
      args: ["cp", "-", "jspf-x:/"],
      want: "copying files to or from the container",
    },
    {
      args: ["version", "--format", "{{json .Server}}"],
      want: "reading the version of the Docker daemon",
    },
    // a call that has no words of its own is still no command
    { args: ["system", "df"], want: "calling the Docker CLI" },
    { args: [], want: "calling the Docker CLI" },
    // a flag where a group's subcommand would be is no subcommand
    { args: ["volume", "--help"], want: "calling the Docker CLI" },
  ];
  for (const c of cases) {
    assert.equal(callWords(c.args), c.want, c.args.join(" "));
  }
});
