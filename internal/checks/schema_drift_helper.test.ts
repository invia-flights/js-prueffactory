// Helper seam for schema.drift (spec 23, ticket 05; R5, P18): the helper
// js/schema-drift.js runs under the host's Node on folders that the test
// prepares, and the Check's own reader reads what it printed. The helper needs
// nothing but Node. Its output shape and each of its limits are pinned here;
// the Docker tests run it in the package's own Node image.
import { ruleDriftChanged } from "./names.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";

import type { ContainerResult, ContainerSpec } from "../docker/driver.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { packageContext, runCheck, tree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { runNode } from "./mocha.testutil.ts";
import { useDriftDocker } from "./schema_drift.ts";
import { ruleDriftCreated } from "./schema_drift_results.ts";

const helperPath = new URL("js/schema-drift.js", import.meta.url).pathname;
const helperSource = readFileSync(helperPath);

const MiB = 1024 * 1024;

/** helperLimits are the two limits that every answer of compare states. */
const helperLimits = { max_file: 4 * MiB, max_total: 12 * MiB };

interface Manifest {
  files: Record<string, string>;
}

interface Compared {
  changed: {
    path: string;
    size: number;
    content?: string;
    too_large?: boolean;
  }[];
  created: { path: string; size: number }[];
  limits: { max_file: number; max_total: number };
}

/** helper runs one step of the helper in a folder of its own. */
function helper(t: TestContext, args: readonly string[]) {
  const dir = tempDir(t);
  const file = join(dir, "schema-drift.js");
  writeFileSync(file, helperSource);
  return runNode(dir, [file, ...args]);
}

/**
 * Scenario is a copy of the project, the Snapshot it came from, and what a
 * generator does to the copy between the manifest and the comparison.
 */
interface Scenario {
  copy: Record<string, string | Uint8Array>;
  snapshot?: Record<string, string | Uint8Array>;
  generate?: (copy: string) => void;
}

/** drift takes the manifest, runs the generator and compares, as the Check does. */
function drift(
  t: TestContext,
  s: Scenario,
): { manifest: Manifest; compared: Compared; raw: string } {
  const copy = tempDir(t);
  const snapshot = tempDir(t);
  writeFiles(copy, s.copy);
  writeFiles(snapshot, s.snapshot ?? s.copy);
  const m = helper(t, ["manifest", copy]);
  assert.equal(m.status, 0, m.stderr);
  const manifestFile = join(tempDir(t), "before.json");
  writeFileSync(manifestFile, m.stdout);
  s.generate?.(copy);
  const c = helper(t, ["compare", copy, snapshot, manifestFile]);
  assert.equal(c.status, 0, c.stderr);
  return {
    manifest: JSON.parse(m.stdout) as Manifest,
    compared: JSON.parse(c.stdout) as Compared,
    raw: c.stdout,
  };
}

function write(root: string, rel: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

// --- the manifest step ---

test("the manifest is one document with the SHA-256 of each regular file, in the order of the walk", (t) => {
  const copy = tempDir(t);
  writeFiles(copy, {
    "b.json": "abc",
    "a/z.json": "",
    "a.json": "abc",
  });

  const r = helper(t, ["manifest", copy]);

  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    files: {
      "a/z.json":
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "a.json":
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      "b.json":
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    },
  });
  assert.deepEqual(Object.keys(JSON.parse(r.stdout) as object), ["files"]);
  assert.deepEqual(Object.keys((JSON.parse(r.stdout) as Manifest).files), [
    "a/z.json",
    "a.json",
    "b.json",
  ]);
});

test("the manifest leaves out node_modules and .git folders at every depth", (t) => {
  const copy = tempDir(t);
  writeFiles(copy, {
    "keep.json": "1",
    "node_modules/x/index.js": "1",
    "pkg/node_modules/y.js": "1",
    ".git/HEAD": "1",
    "pkg/.git/config": "1",
    "pkg/src/a.js": "1",
    ".gitignore": "1",
  });

  const r = helper(t, ["manifest", copy]);

  assert.deepEqual(Object.keys((JSON.parse(r.stdout) as Manifest).files), [
    ".gitignore",
    "keep.json",
    "pkg/src/a.js",
  ]);
});

test("the manifest skips links and special files, so nothing a generator linked to is read", (t) => {
  const copy = tempDir(t);
  const outside = tempDir(t);
  writeFiles(copy, { "real.json": "1", "dir/inner.json": "1" });
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(join(outside, "secret.txt"), join(copy, "link-to-file.json"));
  symlinkSync(outside, join(copy, "link-to-dir"));
  symlinkSync(join(copy, "missing"), join(copy, "dangling.json"));
  execFileSync("mkfifo", [join(copy, "pipe.json")]);

  const r = helper(t, ["manifest", copy]);

  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys((JSON.parse(r.stdout) as Manifest).files), [
    "dir/inner.json",
    "real.json",
  ]);
});

test("a folder that cannot be listed or does not exist has no files", (t) => {
  const r = helper(t, ["manifest", join(tempDir(t), "missing")]);

  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { files: {} });
});

test("a call without a known step prints the usage and exits with 2", (t) => {
  for (const args of [[], ["bogus"]]) {
    const r = helper(t, args);

    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.match(
      r.stderr,
      /^usage: schema-drift\.js manifest <root> \| compare/,
    );
  }
});

// --- the compare step ---

test("the files a generator changed come with their content, the ones it created with their size", (t) => {
  const { compared, raw } = drift(t, {
    copy: { "schemas/a.json": '{"a":1}', "schemas/same.json": "same" },
    generate(copy) {
      write(copy, "schemas/a.json", '{"a":2}');
      write(copy, "schemas/new.json", "123");
    },
    snapshot: { "schemas/a.json": '{"a":1}', "schemas/same.json": "same" },
  });

  assert.deepEqual(Object.keys(JSON.parse(raw) as object), [
    "changed",
    "created",
    "limits",
  ]);
  assert.deepEqual(compared, {
    changed: [
      {
        path: "schemas/a.json",
        size: 7,
        content: Buffer.from('{"a":2}').toString("base64"),
      },
    ],
    created: [{ path: "schemas/new.json", size: 3 }],
    limits: helperLimits,
  });
});

test("a file that the install changed and the generator did not is not drift", (t) => {
  const copy = tempDir(t);
  const snapshot = tempDir(t);
  writeFiles(copy, { "lock.json": "installed" });
  writeFiles(snapshot, { "lock.json": "committed" });
  const m = helper(t, ["manifest", copy]);
  const manifest = join(tempDir(t), "before.json");
  writeFileSync(manifest, m.stdout);

  const c = helper(t, ["compare", copy, snapshot, manifest]);

  assert.deepEqual(JSON.parse(c.stdout), {
    changed: [],
    created: [],
    limits: helperLimits,
  });
});

test("a file that a generator changed and changed back is not drift", (t) => {
  const { compared } = drift(t, {
    copy: { "a.json": "one" },
    generate(copy) {
      write(copy, "a.json", "two");
      write(copy, "a.json", "one");
    },
  });

  assert.deepEqual(compared, {
    changed: [],
    created: [],
    limits: helperLimits,
  });
});

test("a file that a generator removed is not reported", (t) => {
  const { compared } = drift(t, {
    copy: { "a.json": "one", "b.json": "two" },
    generate(copy) {
      rmSync(join(copy, "a.json"));
    },
  });

  assert.deepEqual(compared, {
    changed: [],
    created: [],
    limits: helperLimits,
  });
});

test("a file that is in the manifest but not in the Snapshot is not drift", (t) => {
  const { compared } = drift(t, {
    copy: { "generated-by-install.json": "one" },
    snapshot: {},
    generate(copy) {
      write(copy, "generated-by-install.json", "two");
    },
  });

  assert.deepEqual(compared, {
    changed: [],
    created: [],
    limits: helperLimits,
  });
});

test("a file named like an object property is compared like any other", (t) => {
  const { compared } = drift(t, {
    copy: { constructor: "one", toString: "one" },
    generate(copy) {
      write(copy, "constructor", "two");
      write(copy, "hasOwnProperty", "new");
    },
  });

  assert.deepEqual(
    compared.changed.map((f) => f.path),
    ["constructor"],
  );
  assert.deepEqual(
    compared.created.map((f) => f.path),
    ["hasOwnProperty"],
  );
});

test("compare looks at the same files as the manifest: no node_modules, .git, links or special files", (t) => {
  const outside = tempDir(t);
  writeFileSync(join(outside, "target.json"), "target");
  const { compared } = drift(t, {
    copy: { "a.json": "one" },
    generate(copy) {
      write(copy, "node_modules/x.json", "new");
      write(copy, ".git/x", "new");
      symlinkSync(join(outside, "target.json"), join(copy, "link.json"));
      execFileSync("mkfifo", [join(copy, "pipe.json")]);
      write(copy, "real.json", "new");
    },
  });

  assert.deepEqual(compared, {
    changed: [],
    created: [{ path: "real.json", size: 3 }],
    limits: helperLimits,
  });
});

test("a link in the Snapshot is no file there: the generator's file counts as created", (t) => {
  const outside = tempDir(t);
  writeFileSync(join(outside, "target.json"), "one");
  const snapshot = tempDir(t);
  symlinkSync(join(outside, "target.json"), join(snapshot, "a.json"));
  const copy = tempDir(t);
  const m = helper(t, ["manifest", copy]);
  const manifest = join(tempDir(t), "before.json");
  writeFileSync(manifest, m.stdout);
  writeFileSync(join(copy, "a.json"), "two");

  const c = helper(t, ["compare", copy, snapshot, manifest]);

  assert.deepEqual(JSON.parse(c.stdout), {
    changed: [],
    created: [{ path: "a.json", size: 3 }],
    limits: helperLimits,
  });
});

test("a changed file over 4 MiB is reported without its content, and one of exactly 4 MiB with it", (t) => {
  const { compared } = drift(t, {
    copy: { "exact.bin": "x", "over.bin": "x", "nochange.bin": "x" },
    generate(copy) {
      write(copy, "exact.bin", Buffer.alloc(4 * MiB, 1));
      write(copy, "over.bin", Buffer.alloc(4 * MiB + 1, 1));
    },
  });

  assert.deepEqual(
    compared.changed.map((f) => [f.path, f.size, f.too_large ?? false]),
    [
      ["exact.bin", 4 * MiB, false],
      ["over.bin", 4 * MiB + 1, true],
    ],
  );
  // 4 MiB in base64: 1,398,102 groups of three bytes, four characters each.
  assert.equal(compared.changed[0]?.content?.length, 5_592_408);
  assert.equal(compared.changed[1]?.content, undefined);
});

// Spec 19, ticket 21 (P11): the answer carries the two limits it applied, so
// that the Check states what the helper did and not a number of its own.
test("a changed file of 5 MiB is flagged without content and the answer states the limits of 4 MiB and 12 MiB", (t) => {
  const { compared } = drift(t, {
    copy: { "five.bin": "x" },
    generate(copy) {
      write(copy, "five.bin", Buffer.alloc(5 * MiB, 1));
    },
  });

  assert.deepEqual(compared.changed, [
    { path: "five.bin", size: 5 * MiB, too_large: true },
  ]);
  assert.deepEqual(compared.limits, helperLimits);
});

test("the content of all changed files together stays within 12 MiB; the rest is reported without it", (t) => {
  const names = ["f1.bin", "f2.bin", "f3.bin", "f4.bin"];
  const { compared } = drift(t, {
    copy: Object.fromEntries(names.map((n) => [n, "x"])),
    generate(copy) {
      for (const [i, n] of names.entries()) {
        write(copy, n, Buffer.alloc(4 * MiB, i + 1));
      }
    },
  });

  assert.deepEqual(
    compared.changed.map((f) => [
      f.path,
      f.content !== undefined,
      f.too_large ?? false,
    ]),
    [
      ["f1.bin", true, false],
      ["f2.bin", true, false],
      ["f3.bin", true, false],
      ["f4.bin", false, true],
    ],
  );
});

test("a file too large to carry that equals the Snapshot's is not reported", (t) => {
  const big = Buffer.alloc(5 * MiB, 7);
  const { compared } = drift(t, {
    copy: { "big.bin": "x" },
    snapshot: { "big.bin": big },
    generate(copy) {
      write(copy, "big.bin", big);
    },
  });

  assert.deepEqual(compared, {
    changed: [],
    created: [],
    limits: helperLimits,
  });
});

// --- the Check reads the helper's documents ---

/**
 * runDrift runs schema.drift with a stand-in for the containers: the copy
 * and the Snapshot are folders, and the two helper steps are the real
 * helper. The generator is a function that edits the copy.
 */
async function runDrift(
  t: TestContext,
  committed: Record<string, string>,
  generate: (copy: string) => void,
): Promise<Result> {
  const proj = tree(t, {
    "package.json": '{"name":"demo","scripts":{"gen:schema":"node gen.js"}}',
    "gen.js": "",
    ...committed,
  });
  const copy = tempDir(t);
  const scratch = tempDir(t);
  const place = (arg: string): string =>
    arg.replace(/^\/work/, copy).replace(/^\/snapshot/, proj.root);
  const restore = useDriftDocker({
    createVolume: () => Promise.resolve("jspf-run-drift"),
    runContainer(_signal, _input, spec: ContainerSpec) {
      const cmd = (spec.cmd ?? []).map(place);
      const answer = (stdout = "", exitCode = 0): Promise<ContainerResult> =>
        Promise.resolve({
          exitCode,
          oomKilled: false,
          stdout: Buffer.from(stdout),
          stderr: Buffer.alloc(0),
          stoppedAfterGrace: false,
        });
      if (cmd[0] === "cp") {
        cpSync(proj.root, copy, { recursive: true });
        return answer();
      }
      if (cmd[1] === "/jspf/schema-drift.js") {
        const files = new Map(
          (spec.files ?? []).map((f) => [f.path, Buffer.from(f.content)]),
        );
        const dir = tempDir(t);
        writeFileSync(join(dir, "schema-drift.js"), helperSource);
        let beforePath = "";
        const before = files.get("/jspf/before.json");
        if (before !== undefined) {
          beforePath = join(dir, "before.json");
          writeFileSync(beforePath, before);
        }
        const r = runNode(scratch, [
          join(dir, "schema-drift.js"),
          ...cmd
            .slice(2)
            .map((a) => (a === "/jspf/before.json" ? beforePath : a)),
        ]);
        return answer(r.stdout, r.status ?? -1);
      }
      if (cmd[0] === "node" && cmd[1] === "gen.js") {
        generate(copy);
        return answer();
      }
      return answer();
    },
  });
  t.after(restore);
  return runCheck(
    "schema.drift",
    new Input({
      project: proj,
      context: packageContext(proj, "."),
      snapshotDir: proj.root,
      originalPath: "/original",
      snapshotVolume: "jspf-run-snapshot",
      workVolume: "jspf-run-work",
      network: "jspf-run-net",
    }),
  );
}

test("the Check turns the helper's changed and created files into Findings", async (t) => {
  const res = await runDrift(t, { "schemas/a.json": '{"a":1}' }, (copy) => {
    write(copy, "schemas/a.json", '{"a":2}');
    write(copy, "schemas/new.json", "{}");
  });

  assert.equal(res.status, "completed", res.reason);
  const rules = (res.findings ?? []).map((f) => f.rule_id).sort();
  assert.deepEqual(rules, [ruleDriftChanged, ruleDriftCreated].sort());
});

test("the Check reads a JSON file that a generator only reformatted as no drift", async (t) => {
  const res = await runDrift(
    t,
    { "schemas/a.json": '{"a":1,"b":2}' },
    (copy) => {
      write(copy, "schemas/a.json", '{\n  "b": 2,\n  "a": 1\n}\n');
    },
  );

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(res.findings ?? [], []);
});

test("the Check reports a changed file that is too large to compare as a Limitation", async (t) => {
  const res = await runDrift(t, { "schemas/a.json": "{}" }, (copy) => {
    write(copy, "schemas/a.json", Buffer.alloc(4 * MiB + 1, 0x20));
  });

  // A file that was not compared makes the Check partial (spec 19, P11), and
  // the Limitation states the limits that the real helper applied.
  assert.deepEqual(
    [res.status, res.reasonCode],
    ["partial", "files_too_large_to_compare"],
  );
  assert.deepEqual(res.findings ?? [], []);
  assert.deepEqual(
    (res.limitations ?? []).map((l) => l.reason_code),
    ["files_too_large_to_compare"],
  );
  assert.ok(
    res.limitations?.[0]?.message.includes(
      "4 MiB for one file and 12 MiB for all changed files",
    ),
    res.limitations?.[0]?.message,
  );
});

// Spec 19, ticket 17 (P14): the helper reads a manifest that begins with a byte
// order mark.
test("the compare step reads a manifest that begins with a byte order mark", (t) => {
  const copy = tempDir(t);
  const snapshot = tempDir(t);
  writeFiles(copy, { "a.json": "1" });
  writeFiles(snapshot, { "a.json": "1" });
  const m = helper(t, ["manifest", copy]);
  assert.equal(m.status, 0, m.stderr);
  const manifestFile = join(tempDir(t), "before.json");
  writeFileSync(manifestFile, "﻿" + m.stdout);
  write(copy, "a.json", "2");

  const c = helper(t, ["compare", copy, snapshot, manifestFile]);

  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(
    (JSON.parse(c.stdout) as Compared).changed.map((f) => f.path),
    ["a.json"],
  );
});
