import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { readTar } from "../tarwriter/tar.testutil.ts";
import {
  exists,
  limitedPaths,
  takeIn,
  tarOf,
  tempDir,
  write,
} from "./snapshot.testutil.ts";

// Ports of internal/snapshot/edge_test.go.

const isRoot = process.getuid?.() === 0;

test(
  "unreadable files and special files are left out and listed with their paths",
  { skip: isRoot ? "root can read every file" : false },
  async (t) => {
    const root = tempDir(t);
    write(root, "ok.js", "ok");
    write(root, "locked.js", "secret");
    write(root, "src/locked-too.js", "secret");
    for (const rel of ["locked.js", "src/locked-too.js"])
      chmodSync(join(root, rel), 0);
    execFileSync("mkfifo", [join(root, "pipe")]);

    const s = await takeIn(t, root);

    for (const rel of ["locked.js", "src/locked-too.js", "pipe"]) {
      assert.ok(
        !exists(join(s.dir, rel)),
        `${rel} must be left out of the copy`,
      );
    }
    assert.ok(exists(join(s.dir, "ok.js")), "ok.js is missing");
    assert.deepEqual(
      limitedPaths(s),
      new Map([
        ["locked.js", "unreadable_path"],
        ["pipe", "special_file"],
        ["src/locked-too.js", "unreadable_path"],
      ]),
    );
    // The reason without the path of the machine, and the type of the special file.
    assert.deepEqual(
      s.limitations.map((l) => l.message),
      [
        `cannot read locked.js: permission denied`,
        "pipe is a special file (p---------) and was left out",
        `cannot read src/locked-too.js: permission denied`,
      ],
    );
    assert.equal(s.fileCount, 1, "left-out files do not count");
    // Left-out files do not make the final re-hash differ.
    assert.deepEqual((await s.compare(root, {})).changed, []);
  },
);

test(
  "an unreadable folder is left out with its path",
  { skip: isRoot ? "root can read every folder" : false },
  async (t) => {
    const root = tempDir(t);
    write(root, "ok.js", "ok");
    write(root, "private/a.js", "a");
    chmodSync(join(root, "private"), 0);
    let s;
    try {
      s = await takeIn(t, root);
    } finally {
      // node:test runs after hooks first-in first-out: unlock before the
      // temporary folder is removed.
      chmodSync(join(root, "private"), 0o755);
    }

    assert.equal(limitedPaths(s).get("private"), "unreadable_path");
    assert.deepEqual(
      s.limitations.map((l) => l.message),
      [`cannot read private: permission denied`],
    );
  },
);

test(
  "no Limitation names a path of the machine, not for a file, a folder or a link",
  { skip: isRoot ? "root can read every file" : false },
  async (t) => {
    const root = tempDir(t);
    write(root, "secret.js", "x");
    chmodSync(join(root, "secret.js"), 0);
    write(root, "closed/inside.js", "x");
    symlinkSync("closed/inside.js", join(root, "into"));
    chmodSync(join(root, "closed"), 0);
    let s;
    try {
      s = await takeIn(t, root);
    } finally {
      chmodSync(join(root, "closed"), 0o755);
    }

    assert.deepEqual(
      s.limitations.map((l) => l.message).sort(),
      [
        "cannot read closed: permission denied",
        "cannot read secret.js: permission denied",
        "symlink into cannot be resolved: lstat closed/inside.js: permission denied and was left out",
      ].sort(),
    );
    for (const l of s.limitations) {
      assert.ok(!l.message.includes(root), l.message);
    }
  },
);

// The tool resolves symbolic links before it decides what lies inside the
// root: an absolute link written through another name of the root is still
// inside.
test("an absolute link through an alias of the root is kept as a relative link", async (t) => {
  const root = tempDir(t);
  write(root, "README.md", "readme");
  write(root, "docs/.keep", "");
  const alias = join(tempDir(t), "alias");
  symlinkSync(root, alias);
  symlinkSync(join(alias, "README.md"), join(root, "docs", "readme-link"));

  const s = await takeIn(t, root);

  assert.equal(
    readlinkSync(join(s.dir, "docs", "readme-link")),
    "../README.md",
  );
  assert.deepEqual(s.limitations, []);
});

test("links that leave the root by any route are left out", async (t) => {
  const outside = tempDir(t);
  write(outside, "secret.txt", "do not read");
  write(outside, "dir/inner.txt", "x");
  const root = tempDir(t);
  write(root, "a.txt", "a");
  const links: Record<string, string> = {
    "to-dir": outside, // a folder outside
    dangling: join(outside, "missing.txt"), // does not exist, still outside
    "via-inside": "hop", // inside link that itself points outside
    hop: join(outside, "secret.txt"),
    "loop-a": "loop-b", // cannot be resolved
    "loop-b": "loop-a",
    "to-root-dir": "..", // the parent of the root
    // as text this is the root, on the file system the parent of "outside"
    "chain-up": "to-dir/..",
    // leaves the root and comes back in: the copy has another parent
    returns: "../" + basename(root) + "/a.txt",
  };
  for (const [name, target] of Object.entries(links))
    symlinkSync(target, join(root, name));

  const s = await takeIn(t, root);

  assert.deepEqual([...limitedPaths(s).keys()].sort(), [
    "chain-up",
    "dangling",
    "hop",
    "loop-a",
    "loop-b",
    "returns",
    "to-dir",
    "to-root-dir",
    "via-inside",
  ]);
  assert.deepEqual(readdirSync(s.dir), ["a.txt"]);
  for (const l of s.limitations) {
    assert.ok(
      !(l.message.includes("secret") && l.message.includes("do not read")),
      `a limitation leaks file content: ${l.message}`,
    );
  }
});

// The route of a link is what the file system walks: each link on the way is
// followed before the next ".." applies, so "sub/../.." is not the same as
// ".." as text.
test("a chain of links that leaves the root is left out, the first link and the second", async (t) => {
  const outside = tempDir(t);
  write(outside, "secret.txt", "do not read");
  const root = tempDir(t);
  write(root, "a.txt", "a");
  mkdirSync(join(root, "d1", "d2"), { recursive: true });
  symlinkSync(outside, join(root, "top"));
  symlinkSync("../../top", join(root, "d1", "d2", "sub"));
  symlinkSync("sub/../../..", join(root, "d1", "d2", "up"));

  const s = await takeIn(t, root);

  assert.deepEqual([...limitedPaths(s)].sort(), [
    ["d1/d2/sub", "symlink_outside_root"],
    ["d1/d2/up", "symlink_outside_root"],
    ["top", "symlink_outside_root"],
  ]);
  assert.ok(!exists(join(s.dir, "d1", "d2", "up")));
  assert.ok(!exists(join(s.dir, "d1", "d2", "sub")));
});

test('a link whose ".." follows an inside link out of the root is left out', async (t) => {
  const root = join(tempDir(t), "project");
  write(root, "top/inner.txt", "inner");
  write(root, "a.txt", "a");
  mkdirSync(join(root, "d1", "d2"), { recursive: true });
  symlinkSync("../../top", join(root, "d1", "d2", "sub"));
  // as text this is the root, on the file system it is the root's parent
  symlinkSync("sub/../../..", join(root, "d1", "d2", "up"));
  // the parent of the folder "top" is the root: this one stays
  symlinkSync("sub/..", join(root, "d1", "d2", "back"));

  const s = await takeIn(t, root);

  assert.deepEqual(
    [...limitedPaths(s)],
    [["d1/d2/up", "symlink_outside_root"]],
  );
  assert.equal(readlinkSync(join(s.dir, "d1", "d2", "sub")), "../../top");
  assert.equal(readlinkSync(join(s.dir, "d1", "d2", "back")), "sub/..");
});

test("links that stay inside the root are kept, also through other inside links", async (t) => {
  const root = tempDir(t);
  write(root, "real/x.txt", "x");
  mkdirSync(join(root, "deep", "er"), { recursive: true });
  symlinkSync("b", join(root, "a")); // a link to a link
  symlinkSync("real/x.txt", join(root, "b"));
  symlinkSync("../../a", join(root, "deep", "er", "c")); // up and across
  symlinkSync("real", join(root, "dir-link"));
  symlinkSync("dir-link/../real/x.txt", join(root, "d")); // ".." after a link
  symlinkSync("missing.txt", join(root, "dangling")); // inside, not there

  const s = await takeIn(t, root);

  assert.deepEqual(s.limitations, []);
  for (const [name, want] of [
    ["a", "b"],
    ["b", "real/x.txt"],
    ["deep/er/c", "../../a"],
    ["dir-link", "real"],
    ["d", "dir-link/../real/x.txt"],
    ["dangling", "missing.txt"],
  ] as const) {
    assert.equal(readlinkSync(join(s.dir, name)), want, name);
  }
});

// A relative link is copied as written, so every place its walk stands in
// must be inside the root. Leaving the root and coming back in is not enough:
// in the copy the root has another name and another parent.
test("a walk that follows an absolute link and then leaves the root and comes back is left out", async (t) => {
  const root = join(tempDir(t), "project");
  write(root, "a.txt", "a");
  write(root, "real/x.txt", "x");
  symlinkSync(join(root, "real"), join(root, "abs-dir")); // absolute, inside
  symlinkSync("abs-dir/../a.txt", join(root, "stays"));
  symlinkSync("abs-dir/../../project/a.txt", join(root, "returns"));
  symlinkSync("abs-dir/../../outside", join(root, "leaves"));

  const s = await takeIn(t, root);

  assert.deepEqual([...limitedPaths(s)].sort(), [
    ["leaves", "symlink_outside_root"],
    ["returns", "symlink_outside_root"],
  ]);
  assert.equal(readlinkSync(join(s.dir, "stays")), "abs-dir/../a.txt");
  assert.equal(readlinkSync(join(s.dir, "abs-dir")), "real");
});

test("a link to a missing file whose tail leaves the root and comes back is left out", async (t) => {
  const root = join(tempDir(t), "project");
  write(root, "a.txt", "a");
  symlinkSync("missing/../a.txt", join(root, "stays"));
  symlinkSync("missing/../../project/a.txt", join(root, "returns"));
  symlinkSync("missing/../../project/gone.txt", join(root, "returns-missing"));

  const s = await takeIn(t, root);

  assert.deepEqual([...limitedPaths(s)].sort(), [
    ["returns", "symlink_outside_root"],
    ["returns-missing", "symlink_outside_root"],
  ]);
  assert.equal(readlinkSync(join(s.dir, "stays")), "missing/../a.txt");
});

test("the symlinks test project keeps its inside links and leaves the outside link out", async (t) => {
  const root = new URL("../../testdata/projects/symlinks", import.meta.url)
    .pathname;

  const s = await takeIn(t, root);

  for (const [rel, want] of [
    ["main-link.js", "src/index.js"],
    ["docs/notes-link.md", "notes.md"],
  ] as const) {
    assert.equal(readlinkSync(join(s.dir, rel)), want, rel);
  }
  assert.ok(
    !exists(join(s.dir, "outside-link.md")),
    "outside-link.md must be left out",
  );
  assert.deepEqual(s.limitations, [
    {
      code: "symlink_outside_root",
      message:
        "symlink outside-link.md points outside the project and was left out",
      path: "outside-link.md",
    },
  ]);
  // package.json, src/index.js, docs/notes.md and the two kept links
  assert.equal(s.fileCount, 5);
});

// Spec 25, ticket 19 (finding E15): each reason a link is left out has its own
// code, so a user who reads `symlink_outside_root` finds a link that leaves.
test("the symlink-limits test project gives a link that leaves, a link loop and an unreadable link their own codes", async (t) => {
  const root = new URL(
    "../../testdata/projects/symlink-limits",
    import.meta.url,
  ).pathname;

  const s = await takeIn(t, root);

  assert.equal(readlinkSync(join(s.dir, "main-link.js")), "src/index.js");
  for (const gone of [
    "outside-link.md",
    "loop-link.md",
    "through-file-link.json",
  ]) {
    assert.ok(!exists(join(s.dir, gone)), `${gone} must be left out`);
  }
  assert.deepEqual(s.limitations, [
    {
      code: "symlink_loop",
      message:
        "symlink loop-link.md cannot be resolved: EvalSymlinks: too many links and was left out",
      path: "loop-link.md",
    },
    {
      code: "symlink_outside_root",
      message:
        "symlink outside-link.md points outside the project and was left out",
      path: "outside-link.md",
    },
    {
      code: "symlink_unreadable",
      message:
        "symlink through-file-link.json cannot be resolved: not a directory and was left out",
      path: "through-file-link.json",
    },
  ]);
});

test("every form of a link loop is symlink_loop, also an absolute one and a ring of links", async (t) => {
  const root = join(tempDir(t), "project");
  write(root, "a.txt", "a");
  symlinkSync("self", join(root, "self"));
  symlinkSync("ring-b", join(root, "ring-a"));
  symlinkSync("ring-c", join(root, "ring-b"));
  symlinkSync("ring-a", join(root, "ring-c"));
  symlinkSync(join(root, "abs-self"), join(root, "abs-self"));
  mkdirSync(join(root, "d"));
  symlinkSync("../d/loop", join(root, "d", "loop"));

  const s = await takeIn(t, root);

  assert.deepEqual([...limitedPaths(s)].sort(), [
    ["abs-self", "symlink_loop"],
    ["d/loop", "symlink_loop"],
    ["ring-a", "symlink_loop"],
    ["ring-b", "symlink_loop"],
    ["ring-c", "symlink_loop"],
    ["self", "symlink_loop"],
  ]);
});

// A relative link is copied as written. One that only reaches the root again
// through an alias would point somewhere else inside the copy, so it is left
// out.
test("a relative link that reaches the root through an alias is left out", async (t) => {
  const parent = tempDir(t);
  const root = join(parent, "project");
  write(root, "README.md", "readme");
  symlinkSync(root, join(parent, "alias"));
  symlinkSync("../alias/README.md", join(root, "link"));

  const s = await takeIn(t, root);

  assert.ok(!exists(join(s.dir, "link")));
  assert.equal(limitedPaths(s).get("link"), "symlink_outside_root");
});

// New in the port: Go sorts paths by their bytes. JavaScript's own order
// compares UTF-16 units and puts U+1F600 (a surrogate pair) before U+FF61.
test("paths are ordered by their UTF-8 bytes", async (t) => {
  const root = tempDir(t);
  write(root, "\uff61", "halfwidth");
  write(root, "\u{1f600}", "emoji");

  const s = await takeIn(t, root);

  const sha = (b: string | Buffer) => createHash("sha256").update(b).digest();
  const entry = (path: string, content: string) =>
    sha(`${path}\x00file\x000\x00${sha(content).toString("hex")}`);
  // UTF-8: EF BD A1 before F0 9F 98 80.
  const want = sha(
    Buffer.concat([entry("\uff61", "halfwidth"), entry("\u{1f600}", "emoji")]),
  );
  assert.equal(s.hash, want.toString("hex"));
});

// Go keeps a file name as bytes; Node's string names would turn an invalid
// byte into U+FFFD and lose the file. Linux allows such names, macOS does
// not.
test(
  "a file name that is not valid UTF-8 keeps its bytes",
  {
    skip:
      process.platform !== "linux"
        ? "the file system needs UTF-8 names"
        : false,
  },
  async (t) => {
    const root = tempDir(t);
    const name = Buffer.from([0x61, 0xff, 0x62]);
    writeFileSync(Buffer.concat([Buffer.from(root + "/"), name]), "x");

    const s = await takeIn(t, root);

    const sha = (b: string | Buffer) => createHash("sha256").update(b).digest();
    const entry = sha(
      Buffer.concat([
        name,
        Buffer.from(`\x00file\x000\x00${sha("x").toString("hex")}`),
      ]),
    );
    assert.equal(s.hash, sha(entry).toString("hex"));
    assert.equal(s.fileCount, 1);
    assert.deepEqual((await s.compare(root, {})).changed, []);
  },
);

// Two names that differ only in bytes that are not valid UTF-8 are two files.
// Written as text, both would become "a\ufffd.js" in the archive and one
// would overwrite the other in the volume, so the Checks would see something
// else than the Snapshot hash covers. Go writes the bytes.
test(
  "names that are not valid UTF-8 reach the archive as their bytes",
  {
    skip:
      process.platform !== "linux"
        ? "the file system needs UTF-8 names"
        : false,
  },
  async (t) => {
    const root = tempDir(t);
    const raw = (s: string) => Buffer.from(s, "latin1");
    const at = (name: Buffer) => Buffer.concat([raw(root + "/"), name]);
    writeFileSync(at(raw("a\xfe.js")), "fe");
    writeFileSync(at(raw("a\xff.js")), "ff");
    symlinkSync(raw("a\xff.js"), at(raw("l\xff")));

    const s = await takeIn(t, root);

    assert.deepEqual(
      readTar(await tarOf(s)).map((e) => [
        e.type,
        e.nameBytes.toString("hex"),
        e.linknameBytes.toString("hex"),
        e.content.toString(),
      ]),
      [
        ["0", "61fe2e6a73", "", "fe"],
        ["0", "61ff2e6a73", "", "ff"],
        ["2", "6cff", "61ff2e6a73", ""],
      ],
    );
  },
);
