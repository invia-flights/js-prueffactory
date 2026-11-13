import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { standInDocker, type StandInDocker } from "./docker.testutil.ts";
import { tempDir } from "./fs.testutil.ts";

// The stand-in docker is tested through its own command line, as the Driver
// uses it.

const json = (s: string): Record<string, unknown> =>
  JSON.parse(s) as Record<string, unknown>;

function call(
  d: StandInDocker,
  args: string[],
  options: { input?: string | undefined; env?: Record<string, string> } = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(d.exe, args, {
    encoding: "utf8",
    input: options.input,
    env: { PATH: "/nonexistent", ...options.env },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const image = "node@sha256:abc";
const create = (name: string, ...rest: string[]): string[] => [
  "create",
  "--name",
  name,
  "--pull",
  "never",
  "--label",
  "js-prueffactory.run-id=RUN",
  "--network",
  "none",
  image,
  ...rest,
];

test("a call that no answer covers exits non-zero, names the call and fails the test", (t) => {
  const d = standInDocker(t);
  const r = call(d, ["buildx", "build", "."]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no answer for the call: docker buildx build \./);
  assert.deepEqual(d.unexpected(), [["buildx", "build", "."]]);
  // The check that runs when the test ends.
  assert.throws(() => {
    d.assertCovered();
  }, /docker buildx build \./);
  assert.deepEqual(d.takeUnexpected(), [["buildx", "build", "."]]);
  d.assertCovered();
});

test("a container that no answer matches is an uncovered call when the fallback is null", (t) => {
  const d = standInDocker(t, {
    containers: [{ match: { image: "gitleaks" } }],
    fallback: null,
  });
  const r = call(d, create("jspf-RUN-c1", "true"));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no answer for the call: docker create --name/);
  assert.equal(d.left().containers.length, 0);
  assert.equal(d.takeUnexpected().length, 1);
});

test("the stand-in answers every subcommand a Run uses", (t) => {
  const d = standInDocker(t, { images: [image] });
  const ok = (args: string[], input?: string): string => {
    const r = call(d, args, { input });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };

  assert.equal(
    json(ok(["info", "--format", "{{json .}}"])).ServerVersion,
    "29.4.0",
  );
  assert.equal(
    json(ok(["version", "--format", "{{json .Server}}"])).ApiVersion,
    "1.56",
  );

  ok(["image", "inspect", "--format", "{{.Id}}", image]);
  const missing = call(d, ["image", "inspect", "--format", "{{.Id}}", "x@y"]);
  assert.equal(missing.status, 1);
  ok(["pull", "--quiet", "x@y"]);
  ok(["image", "inspect", "--format", "{{.Id}}", "x@y"]);

  ok(["network", "create", "--internal", "--label", "k=v", "jspf-RUN-net"]);
  ok(["volume", "create", "--label", "k=v", "jspf-RUN-snapshot"]);
  ok([
    "create",
    "--name",
    "jspf-RUN-c1",
    "--pull",
    "never",
    "--label",
    "js-prueffactory.run-id=RUN",
    "--network",
    "jspf-RUN-net",
    "--volume",
    "jspf-RUN-snapshot:/snapshot:ro",
    image,
    "true",
  ]);
  ok(["cp", "-", "jspf-RUN-c1:/"], "tar bytes");
  ok(["start", "--attach", "jspf-RUN-c1"]);
  assert.deepEqual(
    json(ok(["inspect", "--format", "{{json .State}}", "jspf-RUN-c1"])),
    { Running: false, ExitCode: 0, OOMKilled: false },
  );
  ok([
    "ps",
    "--all",
    "--quiet",
    "--filter",
    "label=js-prueffactory.run-id=RUN",
  ]);

  // A volume and a network that a container still uses stay.
  assert.equal(call(d, ["volume", "rm", "jspf-RUN-snapshot"]).status, 1);
  assert.equal(call(d, ["network", "rm", "jspf-RUN-net"]).status, 1);
  ok(["stop", "--time", "2", "jspf-RUN-c1"]);
  ok(["rm", "--force", "--volumes", "jspf-RUN-c1"]);
  ok(["network", "rm", "jspf-RUN-net"]);
  ok(["volume", "rm", "--force", "jspf-RUN-snapshot"]);
  d.assertNothingLeft();
});

test("the record has every call with its arguments, and tells what the Run created and removed", (t) => {
  const d = standInDocker(t);
  call(d, ["network", "create", "--internal", "jspf-RUN-net"]);
  call(d, ["volume", "create", "jspf-RUN-data"]);
  call(d, ["volume", "create", "jspf-cache-npm"]);
  call(d, create("jspf-RUN-c1", "sh", "-c", "echo a\necho b"));
  call(d, ["rm", "--force", "--volumes", "jspf-RUN-c1"]);
  call(d, ["network", "rm", "jspf-RUN-net"]);

  assert.deepEqual(
    d.calls()[3],
    create("jspf-RUN-c1", "sh", "-c", "echo a\necho b"),
  );
  assert.equal(d.calls().length, 6);
  assert.deepEqual(d.created(), {
    containers: ["jspf-RUN-c1"],
    networks: ["jspf-RUN-net"],
    volumes: ["jspf-RUN-data", "jspf-cache-npm"],
  });
  assert.deepEqual(d.removed(), {
    containers: ["jspf-RUN-c1"],
    networks: ["jspf-RUN-net"],
    volumes: [],
  });
  assert.deepEqual(d.left(), {
    containers: [],
    networks: [],
    volumes: ["jspf-RUN-data", "jspf-cache-npm"],
  });
  assert.throws(() => {
    d.assertNothingLeft();
  }, /left resources/);
  call(d, ["volume", "rm", "jspf-RUN-data"]);
  // The shared cache volumes are meant to stay.
  d.assertNothingLeft();
});

test("a container answers with the exit code, the output and the state the scenario states", (t) => {
  const d = standInDocker(t, {
    containers: [
      {
        match: { image: "node", cmd: "boom" },
        exit: 3,
        stdout: "out",
        stderr: "err",
      },
      { match: { cmd: "oom" }, exit: 137, oomKilled: true },
    ],
  });
  call(d, create("jspf-RUN-a", "boom"));
  const a = call(d, ["start", "--attach", "jspf-RUN-a"]);
  assert.equal(a.status, 3);
  assert.equal(a.stdout, "out");
  assert.equal(a.stderr, "err");
  assert.deepEqual(
    json(
      call(d, ["inspect", "--format", "{{json .State}}", "jspf-RUN-a"]).stdout,
    ),
    { Running: false, ExitCode: 3, OOMKilled: false },
  );

  call(d, create("jspf-RUN-b", "oom"));
  call(d, ["start", "--attach", "jspf-RUN-b"]);
  assert.deepEqual(
    json(
      call(d, ["inspect", "--format", "{{json .State}}", "jspf-RUN-b"]).stdout,
    ),
    { Running: false, ExitCode: 137, OOMKilled: true },
  );

  // A container that no answer names gets the default: exit 0, no output.
  call(d, create("jspf-RUN-c", "true"));
  const c = call(d, ["start", "--attach", "jspf-RUN-c"]);
  assert.deepEqual([c.status, c.stdout, c.stderr], [0, "", ""]);
});

test("containers are matched by name suffix, by label and by image and command", (t) => {
  const d = standInDocker(t, {
    containers: [
      { match: { name: "eslint-ctx" }, stdout: "by name" },
      { match: { label: "js-prueffactory.run-id=RUN" }, stdout: "by label" },
    ],
  });
  call(d, create("jspf-RUN2-eslint-ctx", "true"));
  assert.equal(
    call(d, ["start", "--attach", "jspf-RUN2-eslint-ctx"]).stdout,
    "by name",
  );
  call(d, create("jspf-RUN-other", "true"));
  assert.equal(
    call(d, ["start", "--attach", "jspf-RUN-other"]).stdout,
    "by label",
  );
});

test("a file the Run copies out arrives with the stated bytes", (t) => {
  const bytes = Buffer.from([0, 1, 2, 255, 10, 13, 65]);
  const d = standInDocker(t, {
    containers: [
      { match: { cmd: "report" }, files: { "/out/report.bin": bytes } },
    ],
  });
  call(d, create("jspf-RUN-c1", "report"));
  const r = spawnSync(d.exe, ["cp", "jspf-RUN-c1:/out/report.bin", "-"], {
    env: { PATH: "/nonexistent" },
  });
  assert.equal(r.status, 0, r.stderr.toString());
  // The stream is a tar archive with one entry, report.bin.
  const names = spawnSync("tar", ["-tf", "-"], {
    input: r.stdout,
    encoding: "utf8",
  });
  assert.equal(names.stdout.trim(), "report.bin");
  const content = spawnSync("tar", ["-xOf", "-"], { input: r.stdout });
  assert.deepEqual(content.stdout, bytes);

  const gone = call(d, ["cp", "jspf-RUN-c1:/out/none", "-"]);
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /Could not find the file \/out\/none/);
});

test("a container set to hang ends when the Run stops it, and the record shows the stop", async (t) => {
  const d = standInDocker(t, {
    containers: [{ match: { cmd: "wait" }, hang: true }],
  });
  call(d, create("jspf-RUN-hang", "wait"));
  const child = spawn(d.exe, ["start", "--attach", "jspf-RUN-hang"], {
    stdio: "ignore",
  });
  const ended = new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  while (!d.lines().some((l) => l.startsWith("start "))) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(child.exitCode, null, "the container ended by itself");
  assert.equal(
    json(
      call(d, ["inspect", "--format", "{{json .State}}", "jspf-RUN-hang"])
        .stdout,
    ).Running,
    true,
  );

  call(d, ["stop", "--time", "2", "jspf-RUN-hang"]);
  assert.equal(await ended, 137);
  assert.ok(d.lines().includes("stop --time 2 jspf-RUN-hang"));
  assert.deepEqual(
    json(
      call(d, ["inspect", "--format", "{{json .State}}", "jspf-RUN-hang"])
        .stdout,
    ),
    { Running: false, ExitCode: 137, OOMKilled: false },
  );
});

test("a hanging container prints the value of the environment variable the answer names, as a reporter prints its end marker", async (t) => {
  const d = standInDocker(t, {
    containers: [
      {
        match: { cmd: "wait" },
        hang: true,
        stderr: "tests done\n",
        printEnv: "JSPF_END_MARKER",
      },
    ],
  });
  call(d, [
    "create",
    "--name",
    "jspf-RUN-marker",
    "--pull",
    "never",
    "--label",
    "js-prueffactory.run-id=RUN",
    "--env",
    "OTHER=1",
    "--env",
    "JSPF_END_MARKER=@@end-abc@@",
    "--network",
    "none",
    image,
    "wait",
  ]);
  const child = spawn(d.exe, ["start", "--attach", "jspf-RUN-marker"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (b: Buffer) => {
    err += b.toString("utf8");
  });
  const ended = new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  while (!err.includes("@@end-abc@@")) {
    await new Promise((r) => setTimeout(r, 10));
  }

  call(d, ["stop", "--time", "2", "jspf-RUN-marker"]);
  await ended;

  assert.equal(err, "tests done\n@@end-abc@@\n");
});

test("a gated container waits for the test to create its file and then answers", async (t) => {
  const gate = join(tempDir(t), "open");
  const d = standInDocker(t, {
    containers: [{ match: { cmd: "wait" }, gate, stdout: "done\n", exit: 3 }],
  });
  call(d, create("jspf-RUN-gated", "wait"));
  const child = spawn(d.exe, ["start", "--attach", "jspf-RUN-gated"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  let out = "";
  child.stdout.on("data", (b: Buffer) => {
    out += b.toString();
  });
  const ended = new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  while (!d.lines().some((l) => l.startsWith("start "))) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(child.exitCode, null, "the container did not wait for its gate");
  assert.equal(out, "");
  assert.equal(existsSync(gate), false);

  writeFileSync(gate, "");
  assert.equal(await ended, 3);
  assert.equal(out, "done\n");
});

test("a gated call waits for the test to create its file and then answers", async (t) => {
  const gate = join(tempDir(t), "open");
  const d = standInDocker(t, {
    calls: [{ match: "pull * held@*", gate, exit: 1, stderr: "late\n" }],
  });
  const child = spawn(d.exe, ["pull", "--quiet", "held@sha256:1"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (b: Buffer) => {
    err += b.toString();
  });
  const ended = new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(child.exitCode, null, "the call did not wait for its gate");

  writeFileSync(gate, "");
  assert.equal(await ended, 1);
  assert.equal(err, "late\n");
});

test("a call answer fails or delays one call and a pull of one image can fail", (t) => {
  const d = standInDocker(t, {
    calls: [
      { match: "pull * bad@*", exit: 1, stderr: "denied\n" },
      { match: "volume rm *busy", exit: 1, stderr: "volume is in use\n" },
    ],
  });
  const bad = call(d, ["pull", "--quiet", "bad@sha256:1"]);
  assert.equal(bad.status, 1);
  assert.equal(bad.stderr, "denied\n");
  assert.equal(call(d, ["pull", "--quiet", "good@sha256:1"]).status, 0);
  assert.equal(call(d, ["volume", "rm", "jspf-busy"]).status, 1);
});

test("an answer with times covers only the first calls that match it", (t) => {
  const d = standInDocker(t, {
    calls: [{ match: "pull * flaky@*", exit: 1, stderr: "503\n", times: 2 }],
  });
  const args = ["pull", "--quiet", "flaky@sha256:1"];
  assert.equal(call(d, args).status, 1);
  assert.equal(call(d, args).status, 1);
  assert.equal(call(d, args).status, 0);
  assert.equal(call(d, args).status, 0);
});

test("a slowed call waits and is then answered as it would be without the answer", (t) => {
  const d = standInDocker(t, {
    calls: [{ match: "network rm *", delayMs: 300, slow: true }],
  });
  assert.equal(call(d, ["network", "create", "n1"]).status, 0);
  const started = Date.now();
  assert.equal(call(d, ["network", "rm", "n1"]).status, 0);
  assert.ok(Date.now() - started >= 250, "the call did not wait");
  assert.deepEqual(d.left().networks, [], "the network was not removed");
});

test("the stand-in never talks to a daemon", (t) => {
  const d = standInDocker(t);
  const env = {
    DOCKER_HOST: "unix:///nonexistent/docker.sock",
    DOCKER_CONTEXT: "nonexistent",
  };
  const r = call(d, ["info", "--format", "{{json .}}"], { env });
  assert.equal(r.status, 0);
  assert.equal(json(r.stdout).NCPU, 8);
  assert.equal(call(d, ["network", "create", "n"], { env }).status, 0);
});

test("a create that is killed in the middle leaves nothing or a whole container, so that a cleanup finds everything that exists", async (t) => {
  // A real daemon makes a container in one step, and a test that cancels a Run
  // kills the docker client at any moment. A half-made container, one that
  // exists without its labels, would be one that no cleanup can find.
  const d = standInDocker(t);
  for (let batch = 0; batch < 40; batch++) {
    await Promise.all(
      Array.from({ length: 10 }, (_, k) => {
        const i = batch * 10 + k;
        const child = spawn(
          d.exe,
          create(`jspf-RUN-killed-${String(i)}`, "true"),
          { stdio: "ignore" },
        );
        const ended = new Promise((resolve) => child.on("close", resolve));
        setTimeout(() => child.kill("SIGKILL"), 1 + (i % 15));
        return ended;
      }),
    );
  }
  const found = call(d, [
    "ps",
    "--all",
    "--quiet",
    "--filter",
    "label=js-prueffactory.run-id=RUN",
  ])
    .stdout.split("\n")
    .filter((l) => l !== "")
    .sort();
  assert.deepEqual(found, d.left().containers);
});

test("of several creates of one name at the same time exactly one succeeds, and the others name the taken name", async (t) => {
  const d = standInDocker(t);
  for (let round = 0; round < 4; round++) {
    const name = `jspf-lock-round-${String(round)}`;
    const results = await Promise.all(
      Array.from(
        { length: 6 },
        () =>
          new Promise<{ status: number | null; stderr: string }>((resolve) => {
            const child = spawn(d.exe, create(name, "true"), {
              stdio: ["ignore", "ignore", "pipe"],
            });
            let stderr = "";
            child.stderr.on("data", (p: Buffer) => {
              stderr += p.toString();
            });
            child.on("close", (status) => {
              resolve({ status, stderr });
            });
          }),
      ),
    );
    assert.equal(results.filter((r) => r.status === 0).length, 1);
    for (const r of results.filter((x) => x.status !== 0)) {
      assert.match(r.stderr, /container name "\/.*" is already in use/);
    }
  }
});

test("a listing with a format of labels, ID and name prints what the template says", (t) => {
  const d = standInDocker(t);
  d.plant("container", "jspf-lock-x", {
    "js-prueffactory.lock": "jspf-lock-x",
    "js-prueffactory.host": "h1",
  });
  const r = call(d, [
    "ps",
    "--all",
    "--filter",
    "label=js-prueffactory.lock=jspf-lock-x",
    "--format",
    '{{.ID}}|{{.Label "js-prueffactory.host"}}|{{.Label "js-prueffactory.absent"}}|{{.Name}}',
  ]);
  assert.equal(r.stdout, "jspf-lock-x|h1||jspf-lock-x\n");
});

test("a listing with --quiet and --format ignores the format, prints IDs and warns, as the real CLI does", (t) => {
  const d = standInDocker(t);
  d.plant("container", "jspf-run-c1", { "js-prueffactory.run-id": "RUN" });
  d.plant("network", "jspf-run-net", { "js-prueffactory.run-id": "RUN" });
  d.plant("volume", "jspf-run-vol", { "js-prueffactory.run-id": "RUN" });
  const filter = ["--filter", "label=js-prueffactory.run-id=RUN"];
  const warning =
    "WARNING: Ignoring custom format, because both --format and --quiet are set.\n";

  const ps = call(d, [
    "ps",
    "--all",
    "--quiet",
    ...filter,
    "--format",
    "{{.Names}}",
  ]);
  assert.match(ps.stdout, /^[0-9a-f]{12}\n$/);
  assert.equal(ps.stderr, warning);
  const net = call(d, [
    "network",
    "ls",
    "-q",
    ...filter,
    "--format",
    "{{.Name}}",
  ]);
  assert.match(net.stdout, /^[0-9a-f]{12}\n$/);
  assert.equal(net.stderr, warning);
  // A volume's ID is its name.
  const vol = call(d, [
    "volume",
    "ls",
    "-q",
    ...filter,
    "--format",
    "{{.Name}}",
  ]);
  assert.equal(vol.stdout, "jspf-run-vol\n");
  // Either flag alone is as before: names with a format, no warning.
  const named = call(d, ["ps", "--all", ...filter, "--format", "{{.Names}}"]);
  assert.equal(named.stdout, "jspf-run-c1\n");
  assert.equal(named.stderr, "");
});

test("a container that fills its volume makes the volume filled for the probe that asks later", (t) => {
  const d = standInDocker(t, {
    containers: [
      { match: { name: "probe" }, exit: 1, filledOnly: true },
      { match: { name: "install" }, fills: true },
    ],
  });
  const make = (name: string, mount: string): string[] => [
    "create",
    "--name",
    name,
    "--pull",
    "never",
    "--volume",
    mount,
    image,
    "true",
  ];
  call(d, ["volume", "create", "v1"]);
  call(d, make("jspf-RUN-probe", "v1:/m:ro"));
  assert.equal(call(d, ["start", "--attach", "jspf-RUN-probe"]).status, 1);

  call(d, make("jspf-RUN-install", "v1:/m"));
  assert.equal(call(d, ["start", "--attach", "jspf-RUN-install"]).status, 0);

  call(d, make("jspf-RUN2-probe", "v1:/m:ro"));
  assert.equal(call(d, ["start", "--attach", "jspf-RUN2-probe"]).status, 0);
  // Another volume is not filled by it.
  call(d, ["volume", "create", "v2"]);
  call(d, make("jspf-RUN3-probe", "v2:/m:ro"));
  assert.equal(call(d, ["start", "--attach", "jspf-RUN3-probe"]).status, 1);
});
