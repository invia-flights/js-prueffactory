import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { fakeServer, oracle } from "./fakeserver.testutil.ts";
import { liveSources, run } from "./main.ts";
import type { Sources } from "./update.ts";
import { tempDir } from "../../internal/cli/cli.testutil.ts";
import {
  allNew,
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
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new Capture();
  const stderr = new Capture();
  const code = await run(
    new AbortController().signal,
    args,
    stdout,
    stderr,
    src,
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
// TypeScript command must say and exit the same, for the flags and for a
// folder without a table.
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
