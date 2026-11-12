// The one reader of project files (spec 21, finding E1): a read through a
// link in the middle of a path cannot leave the Snapshot, whatever the
// Snapshot step did. The tests plant links into a folder on the file system
// and call the reader and its callers; they need no Docker.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { Project } from "../discovery/discovery.ts";
import { tempDir, writeTree } from "./checks.testutil.ts";
import { composeRemoteIncludes } from "./compose_includes.ts";
import { Input } from "./input.ts";
import {
  errNotRegular,
  outsideReadLimitations,
  readCapped,
  readGuarded,
  readProjectFile,
  regularSize,
  sha256File,
} from "./readcap.ts";

/** planted is a Snapshot with a folder link in the middle of a path to a file of the host. */
function planted(t: TestContext): { snapshot: string; outside: string } {
  const outside = writeTree(t, {
    "outside-secret.txt": "sk_prod_outside-secret\n",
    "evil.yaml": "include: https://evil.example/remote.yaml\n",
  });
  const snapshot = writeTree(t, {
    "package.json": "{}",
    "d1/d2/inside.txt": "inside\n",
  });
  symlinkSync(outside, join(snapshot, "d1/d2/dir-link"));
  return { snapshot, outside };
}

function inputFor(snapshot: string): Input {
  return new Input({
    project: new Project(snapshot),
    context: null as never,
    snapshotDir: snapshot,
  });
}

const throughLink = "d1/d2/dir-link/outside-secret.txt";

test("the reader refuses a read through a link in the middle of a path and says why", (t) => {
  const { snapshot } = planted(t);

  const out = readGuarded(snapshot, throughLink, {
    limit: 1 << 20,
    over: "refuse",
  });

  assert.equal(out.kind, "outside");
  assert.throws(() => readProjectFile({ snapshotDir: snapshot }, throughLink), {
    message: errNotRegular.message,
  });
  assert.equal(regularSize(snapshot, throughLink), undefined);
  const limits = outsideReadLimitations(snapshot);
  assert.deepEqual(
    limits.map((l) => [l.reason_code, l.path]),
    [["symlink_outside_root", throughLink]],
  );
  assert.match(limits[0]?.message ?? "", /outside the Snapshot/);
  assert.deepEqual(outsideReadLimitations(snapshot), [], "taken once");
});

test("the reader of compose includes does not follow an include through a link out of the Snapshot", (t) => {
  const { snapshot } = planted(t);
  writeFileSync(
    join(snapshot, "compose.yaml"),
    "include:\n  - d1/d2/dir-link/evil.yaml\n  - d1/d2/inside.yaml\nservices: {}\n",
  );
  writeFileSync(
    join(snapshot, "d1/d2/inside.yaml"),
    "include: https://inside.example/remote.yaml\n",
  );

  const remotes = composeRemoteIncludes(inputFor(snapshot), {
    files: ["compose.yaml"],
  });

  // Only the include of the file inside the Snapshot is found: the file
  // behind the link holds a remote include that nobody may read.
  assert.deepEqual(
    remotes.map((r) => [r.file, r.value]),
    [["d1/d2/inside.yaml", "https://inside.example/remote.yaml"]],
  );
  assert.deepEqual(
    outsideReadLimitations(snapshot).map((l) => l.path),
    ["d1/d2/dir-link/evil.yaml"],
  );
});

test("the hash refuses the same path and an in-root link hashes its target", (t) => {
  const { snapshot } = planted(t);
  const want = createHash("sha256").update("inside\n").digest("hex");
  symlinkSync("d2", join(snapshot, "d1/in-root-dir-link"));
  symlinkSync("inside.txt", join(snapshot, "d1/d2/in-root-file-link"));
  const input = inputFor(snapshot);

  assert.equal(input.fileSHA256(throughLink), null);
  assert.equal(sha256File(snapshot, throughLink), null);
  assert.equal(input.fileSHA256("d1/d2/inside.txt"), want);
  assert.equal(input.fileSHA256("d1/d2/in-root-file-link"), want);
  assert.equal(input.fileSHA256("d1/in-root-dir-link/inside.txt"), want);
  assert.equal(
    input.location("primary", "d1/d2/in-root-file-link", 1, 1).file_sha256,
    want,
  );
  assert.equal(input.fileSHA256("d1/d2"), null, "a folder");
  assert.equal(input.fileSHA256("d1/d2/missing.txt"), null);
  assert.deepEqual(
    outsideReadLimitations(snapshot).map((l) => l.path),
    [throughLink],
  );
});

test("a link that stays inside the Snapshot is followed by the reader", (t) => {
  const { snapshot } = planted(t);
  symlinkSync("../d2", join(snapshot, "d1/d2/loop-back"));
  symlinkSync("d2/inside.txt", join(snapshot, "d1/file-link"));

  for (const rel of ["d1/file-link", "d1/d2/loop-back/inside.txt"]) {
    assert.equal(
      Buffer.from(readCapped(snapshot, rel, 1024)).toString(),
      "inside\n",
      rel,
    );
  }
  assert.deepEqual(outsideReadLimitations(snapshot), []);
});

test("a link to a file outside the Snapshot in the last element is refused too", (t) => {
  const { snapshot, outside } = planted(t);
  symlinkSync(join(outside, "outside-secret.txt"), join(snapshot, "last-link"));

  const out = readGuarded(snapshot, "last-link", {
    limit: 1024,
    over: "refuse",
  });

  assert.equal(out.kind, "outside");
  assert.equal(sha256File(snapshot, "last-link"), null);
  assert.deepEqual(
    outsideReadLimitations(snapshot).map((l) => l.path),
    ["last-link"],
  );
});

test("a named pipe, a folder, a socket and a device are refused, and the pipe does not block", async (t) => {
  const snapshot = writeTree(t, { "dir/file.txt": "x" });
  execFileSync("mkfifo", [join(snapshot, "pipe")]);
  const socketFolder = tempDir(t);
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(join(socketFolder, "s"), resolve);
  });
  t.after(() => server.close());
  const opts = { limit: 1024, over: "refuse" } as const;

  // A read that opened the pipe without O_NONBLOCK would wait for a writer
  // and the test would end at its timeout.
  assert.equal(readGuarded(snapshot, "pipe", opts).kind, "not_regular");
  assert.equal(readGuarded(snapshot, "dir", opts).kind, "not_regular");
  assert.equal(readGuarded(socketFolder, "s", opts).kind, "not_regular");
  assert.equal(readGuarded("/dev", "null", opts).kind, "not_regular");
  assert.equal(regularSize(snapshot, "pipe"), undefined);
  assert.equal(sha256File(snapshot, "pipe"), null);
  assert.equal(sha256File(socketFolder, "s"), null);
  assert.equal(sha256File("/dev", "null"), null);
  assert.deepEqual(outsideReadLimitations(snapshot), []);
});

test("a link to nothing or round in a circle is no regular file, and a missing path is a missing file", (t) => {
  const snapshot = writeTree(t, { "a/b.txt": "x" });
  symlinkSync("nowhere", join(snapshot, "dangling"));
  symlinkSync("loop-b", join(snapshot, "loop-a"));
  symlinkSync("loop-a", join(snapshot, "loop-b"));

  for (const rel of ["dangling", "loop-a"]) {
    assert.throws(() => readCapped(snapshot, rel, 1024), {
      message: errNotRegular.message,
    });
  }
  assert.throws(() => readCapped(snapshot, "a/missing.txt", 1024), /lstat/);
  assert.deepEqual(outsideReadLimitations(snapshot), []);
});

test("the size cap of the caller holds", (t) => {
  const snapshot = writeTree(t, { "big.txt": "0123456789", "a/b/c.txt": "ab" });
  mkdirSync(join(snapshot, "empty"));

  assert.equal(
    readGuarded(snapshot, "big.txt", { limit: 9, over: "refuse" }).kind,
    "too_large",
  );
  const exact = readGuarded(snapshot, "big.txt", { limit: 10, over: "refuse" });
  assert.equal(exact.kind, "ok");
  const cut = readGuarded(snapshot, "big.txt", { limit: 4, over: "truncate" });
  assert.equal(cut.kind === "ok" ? cut.data.toString() : "", "0123");
  assert.throws(() => readCapped(snapshot, "big.txt", 9), /size limit/);
  assert.throws(() => readCapped(snapshot, "a/missing.txt", 9), /lstat/);
});
