import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { fakeServer, oracle } from "./fakeserver.testutil.ts";
import { liveSources, run } from "./main.ts";
import type { FileOps, Sources } from "./update.ts";
import { tempDir } from "../../internal/cli/cli.testutil.ts";
import {
  allNew,
  FlakyFiles,
  newDigest,
  oldDigest,
  oldSum,
  stillPinned,
  tableSource,
  writeTable,
} from "./update.testutil.ts";

class Capture extends Writable {
  text = "";
  override _write(
    chunk: Buffer,
    _enc: BufferEncoding,
    done: (err?: Error | null) => void,
  ): void {
    this.text += chunk.toString("utf8");
    done();
  }
}

async function call(
  args: string[],
  src: Sources,
  files?: FileOps,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new Capture();
  const stderr = new Capture();
  const code = await run(
    new AbortController().signal,
    args,
    stdout,
    stderr,
    src,
    files,
  );
  return { code, stdout: stdout.text, stderr: stderr.text };
}

// Go: TestTheCommandRewritesTheTableAndListsTheChanges.
test("the command rewrites the table and lists the changes", async (t) => {
  const dir = writeTable(t, "tool.ts", tableSource);
  const r = await call(["-dir", dir], allNew());
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /node:24\.1\.0: /);
  assert.ok(r.stdout.includes(newDigest), r.stdout);
  assert.ok(
    !readFileSync(join(dir, "tool.ts"), "utf8").includes(oldDigest),
    "the table still has the old digests",
  );
});

// Go: TestTheCommandInDryRunModeLeavesTheTableAlone.
test("the command in dry-run mode leaves the table alone", async (t) => {
  const dir = writeTable(t, "tool.ts", tableSource);
  const r = await call(["-dry-run", "-dir", dir], allNew());
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(join(dir, "tool.ts"), "utf8"), tableSource);
});

// Go: TestTheCommandFailsWithExitCode1WhenAnImageIsRefused.
test("the command fails with exit code 1 when an image is refused", async (t) => {
  const dir = writeTable(t, "tool.ts", tableSource);
  const src = allNew();
  src.refused.set("node:24.1.0", "has no linux/arm64 entry in its index");
  const r = await call(["-dir", dir], src);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /arm64/);
});

const here = fileURLToPath(new URL(".", import.meta.url));
const realTable = join(here, "../../internal/toolset");

// The real table, asked on a day when nothing upstream has moved: the command
// finds nothing to change. The tests name no pinned value, so a bump of a tag
// does not fail them (spec 23, finding D13; the Go build's recorded plan of
// the real table is dropped from the oracle).
describe("on a clean tree the command finds no difference", () => {
  test("-dry-run reports nothing and writes nothing", async () => {
    const src = await stillPinned(realTable);
    // The table has image digests, release archives and plain files, so the
    // empty answer is a real "nothing changed" and not "nothing was asked".
    assert.ok(src.digests.size > 20, "the table has few images");
    assert.ok(src.checksums.size > 0, "the table has no release archive");
    assert.ok(src.fileSums.size > 0, "the table has no plain file");
    const r = await call(["-dry-run", "-dir", realTable], src);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "the table is up to date\n");
    assert.equal(r.stderr, "");
  });

  test("a run without -dry-run leaves every file of the table as it is", async (t) => {
    const copy = tempDir(t);
    cpSync(realTable, copy, {
      recursive: true,
      filter: (src) => !src.includes("node_modules"),
    });
    const before = new Map(
      readdirSync(copy)
        .filter((f) => f.endsWith(".ts"))
        .map((f) => [f, readFileSync(join(copy, f), "utf8")]),
    );
    const r = await call(["-dir", copy], await stillPinned(copy));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "the table is up to date\n");
    for (const [f, text] of before) {
      assert.equal(readFileSync(join(copy, f), "utf8"), text, f);
    }
  });

  test("an image that has no arm64 entry fails the command and names the image", async () => {
    const src = await stillPinned(realTable);
    const [key] = [...src.digests.keys()];
    assert.ok(key);
    src.refused.set(key, "has no linux/arm64 entry in its index");
    const r = await call(["-dry-run", "-dir", realTable], src);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.equal(
      r.stderr,
      `toolsetupdate: nothing was written:\n${key}: has no linux/arm64 entry in its index\n`,
    );
  });
});

// The command's own sources, liveSources, ask a registry and a release server
// over HTTP. The fake server stands in for both: the index for an image,
// "archive <path>" for a checksum file, "content of <path>" for a plain file.
// Every kind of pin must be asked for in its own way and written.
test("the command fetches the digest of an image and the checksums of an archive and of a plain file", async (t) => {
  const plain = "https://example.test/v1.0.0/pod-v1.json";
  const table = `${tableSource}
export const schemas = [{ raw: "${plain}", sha256: "${oldSum}" }];
`;
  const sha = (s: string | Buffer): string =>
    createHash("sha256").update(s).digest("hex");
  const dir = writeTable(t, "tool.ts", table);
  const r = await call(["-dir", dir], liveSources(await fakeServer(t)));
  assert.equal(r.code, 0, r.stderr);
  const written = readFileSync(join(dir, "tool.ts"), "utf8");
  // The registry's answer is the digest of the index body.
  const index = readFileSync(join(here, "testdata/index-alpine.json"));
  assert.ok(written.includes(`sha256:${sha(index)}`), "image digest");
  assert.ok(!written.includes(oldDigest), "an old image digest is left");
  // The release server publishes <archive>.sha256sum.
  assert.ok(
    written.includes(sha("archive /bin-v3.1.0-linux-amd64.tar.gz.sha256sum")),
    "archive checksum",
  );
  // A plain file is hashed from its content.
  assert.ok(written.includes(sha("content of /v1.0.0/pod-v1.json")), "file");
  assert.ok(!written.includes(oldSum), "an old checksum is left");
  assert.match(r.stdout, /values rewritten; review the diff/);
});

// The Go oracle ran the Go command with recorded registry answers; the
// TypeScript command must say and exit the same, for the flags. (The two
// entries for a mistyped folder are dropped: spec 24, ticket 03, finding D8.)
describe("the command answers what the Go command answered", () => {
  for (const c of oracle.runs) {
    test(c.name, async (t) => {
      const fetch = await fakeServer(t, { manifests: c.manifests });
      const src = liveSources(fetch);
      const args = c.args.map((a, i) =>
        c.args[i - 1] === "-dir" ? join(here, a) : a,
      );
      const r = await call(args, src);
      assert.equal(r.code, c.exitCode);
      assert.equal(r.stdout, c.stdout.replace(/^(\w+)\.go: /gm, "$1.ts: "));
      assert.equal(r.stderr, c.stderr);
    });
  }
});

// Spec 24, ticket 03, finding D8: the command writes all of its files or none.
describe("a failing write leaves the table as it was", () => {
  // Three table files that all change under allNew.
  function threeFiles(t: TestContext): string {
    const dir = tempDir(t);
    for (const name of ["a.ts", "b.ts", "c.ts"]) {
      writeFileSync(join(dir, name), tableSource);
    }
    return dir;
  }
  const listing = (dir: string): string[] => readdirSync(dir).sort();

  test("when the second file cannot be written, nothing changed", async (t) => {
    const dir = threeFiles(t);
    const files = new FlakyFiles(
      (op, path) => op === "write" && path.includes("b.ts"),
    );
    const r = await call(["-dir", dir], allNew(), files);
    assert.notEqual(r.code, 0);
    assert.equal(r.stdout, "");
    for (const name of ["a.ts", "b.ts", "c.ts"]) {
      assert.equal(readFileSync(join(dir, name), "utf8"), tableSource, name);
    }
    assert.deepEqual(
      listing(dir),
      ["a.ts", "b.ts", "c.ts"],
      "a temporary file is left",
    );
    assert.match(r.stderr, /nothing changed/);
    assert.doesNotMatch(r.stderr, /nothing was written/);
    assert.match(r.stderr, /writing .*b\.ts/);
    assert.match(r.stderr, /disk full/);
  });

  test("when a rename fails after another succeeded, the message names both groups", async (t) => {
    const dir = threeFiles(t);
    const files = new FlakyFiles(
      (op, path) => op === "rename" && path.endsWith("b.ts"),
    );
    const r = await call(["-dir", dir], allNew(), files);
    assert.notEqual(r.code, 0);
    assert.deepEqual(
      listing(dir),
      ["a.ts", "b.ts", "c.ts"],
      "a temporary file is left",
    );
    assert.ok(
      readFileSync(join(dir, "a.ts"), "utf8").includes(newDigest),
      "a.ts",
    );
    assert.equal(readFileSync(join(dir, "b.ts"), "utf8"), tableSource);
    assert.equal(readFileSync(join(dir, "c.ts"), "utf8"), tableSource);
    assert.match(r.stderr, /renaming .*b\.ts/);
    assert.match(r.stderr, /already replaced:\n\s+\S*a\.ts\n/);
    assert.match(r.stderr, /not replaced:\n\s+\S*b\.ts\n\s+\S*c\.ts\n/);
    assert.doesNotMatch(r.stderr, /nothing changed/);
  });

  test("a temporary file that cannot be removed is named", async (t) => {
    const dir = threeFiles(t);
    const files = new FlakyFiles(
      (op, path) =>
        (op === "write" && path.includes("b.ts")) ||
        (op === "remove" && path.includes("a.ts")),
    );
    const r = await call(["-dir", dir], allNew(), files);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /could not be removed:\n\s+\S*a\.ts[^\n]*\n/);
  });

  test("a run that wrote lists every file, and -dry-run lists the same and writes none", async (t) => {
    const dir = threeFiles(t);
    const dry = await call(["-dry-run", "-dir", dir], allNew());
    assert.equal(dry.code, 0, dry.stderr);
    for (const name of ["a.ts", "b.ts", "c.ts"]) {
      assert.equal(readFileSync(join(dir, name), "utf8"), tableSource, name);
    }
    const real = await call(["-dir", dir], allNew());
    assert.equal(real.code, 0, real.stderr);
    const named = (out: string, verb: string): string[] =>
      [...out.matchAll(new RegExp(`^${verb} (.*)$`, "gm"))].map(
        (m) => m[1] ?? "",
      );
    const files = ["a.ts", "b.ts", "c.ts"].map((n) => join(dir, n));
    assert.deepEqual(named(dry.stdout, "would write"), files);
    assert.deepEqual(named(real.stdout, "wrote"), files);
    assert.deepEqual(listing(dir), ["a.ts", "b.ts", "c.ts"]);
  });
});

// Spec 24, ticket 03, finding D8: the Go build said "the table is up to date"
// with exit code 0 for a folder that does not exist or holds no table. The
// two entries of go-oracle.json that recorded that answer are dropped.
describe("a folder without a toolset is an error with exit code 2", () => {
  test("a folder that does not exist", async (t) => {
    const dir = join(tempDir(t), "nothing-here");
    const r = await call(["-dir", dir], allNew());
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(
      r.stderr,
      `toolsetupdate: ${dir}: the folder does not exist\n`,
    );
  });

  test("a path that is a file", async (t) => {
    const dir = writeTable(t, "tool.ts", tableSource);
    const file = join(dir, "tool.ts");
    const r = await call(["-dir", file], allNew());
    assert.equal(r.code, 2);
    assert.equal(r.stderr, `toolsetupdate: ${file}: not a folder\n`);
  });

  test("a folder that holds no table", async (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, "notes.json"), "{}");
    writeFileSync(join(dir, "plain.ts"), "export const x = 1;\n");
    mkdirSync(join(dir, "sub"));
    const r = await call(["-dir", dir], allNew());
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(
      r.stderr,
      `toolsetupdate: ${dir}: the folder holds no toolset (no pinned image digest or checksum found)\n`,
    );
  });
});
